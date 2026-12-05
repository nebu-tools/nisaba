//! Optional OIDC single sign-on: Authorization Code flow with PKCE (S256),
//! discovery, JWKS fetching, and RS256/ES256 ID token verification via `ring`.
//!
//! Security invariants:
//! - Pending auth state is bounded in size and TTL and bound to an `HttpOnly`
//!   cookie to prevent login CSRF.
//! - States are single-use (consumed on first callback lookup).
//! - ID tokens are verified cryptographically (RS256 or ES256) and checked for
//!   `iss`, `aud`, `azp`, `exp`, `nbf`, `iat`, `sub`, and `nonce`.
//! - Roles and groups are never read from the identity provider.
//! - Secrets, authorization codes, ID tokens, and email addresses are never logged.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use ring::signature::{
    ECDSA_P256_SHA256_FIXED, RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents, UnparsedPublicKey,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq as _;
use url::Url;

use crate::limits::{OIDC_STATE_MAX, OIDC_STATE_TTL};
use crate::store::OidcConfig;

/// Maximum bytes accepted from OIDC discovery, token, or JWKS responses.
const MAX_OIDC_RESPONSE: usize = 256 * 1024;
/// Allowed clock skew when validating `exp`.
const CLOCK_SKEW_SECS: i64 = 60;
/// Maximum seconds `iat` may lie in the future.
const MAX_IAT_FUTURE_SECS: i64 = 300;

/// Cookie name used to bind an OIDC authorization request to the initiating browser.
pub const OIDC_COOKIE_NAME: &str = "nisaba_oidc";

/// Pending OIDC authorization request kept between `/api/oidc/start` and `/api/oidc/callback`.
#[derive(Clone)]
pub struct PendingAuth {
    pub issuer: String,
    pub nonce: String,
    pub code_verifier: String,
    pub cookie_bind: String,
    pub invite_token: Option<String>,
    pub created_at: Instant,
}

/// Bounded in-memory store for pending OIDC states.
#[derive(Default)]
pub struct PendingAuthStore {
    entries: Mutex<HashMap<String, PendingAuth>>,
}

impl PendingAuthStore {
    pub fn insert(&self, state: String, pending: PendingAuth) {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        map.retain(|_, v| now.duration_since(v.created_at) <= OIDC_STATE_TTL);
        while map.len() >= OIDC_STATE_MAX {
            let oldest = map
                .iter()
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                map.remove(&k);
            } else {
                break;
            }
        }
        map.insert(state, pending);
    }

    /// Atomically removes and validates `state` against `cookie_bind`.
    /// Returns `None` if unknown, expired, or bound to a different cookie.
    pub fn take(&self, state: &str, cookie_bind: &str) -> Option<PendingAuth> {
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pending = map.remove(state)?;
        if Instant::now().duration_since(pending.created_at) > OIDC_STATE_TTL {
            return None;
        }
        if !bool::from(cookie_bind.as_bytes().ct_eq(pending.cookie_bind.as_bytes())) {
            return None;
        }
        Some(pending)
    }
}

/// Generates a 32-byte random base64url (no padding) token.
#[must_use]
pub fn random_token() -> String {
    let mut raw = [0u8; 32];
    rand::Rng::fill(&mut rand::thread_rng(), &mut raw);
    URL_SAFE_NO_PAD.encode(raw)
}

/// Computes the PKCE S256 code challenge for `verifier`.
#[must_use]
pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Validates an OIDC issuer URL without altering its trailing slash.
///
/// Requires `https://`, except `http://` is permitted for loopback hosts or when
/// `allow_insecure_http` is set.
pub fn validate_issuer(raw: &str, allow_insecure_http: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    let url = Url::parse(trimmed).map_err(|_| "enter a valid http or https URL".to_owned())?;
    check_url_scheme(&url, allow_insecure_http)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("issuer URL must not contain credentials".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("issuer URL must not contain a query or fragment".into());
    }
    Ok(trimmed.to_owned())
}

fn check_url_scheme(url: &Url, allow_insecure_http: bool) -> Result<(), String> {
    match url.scheme() {
        "https" => Ok(()),
        "http" => {
            let host = url.host_str().unwrap_or("");
            if is_loopback_host(host) || allow_insecure_http {
                Ok(())
            } else {
                Err("issuer URL must use https (plain http is allowed only for loopback)".into())
            }
        }
        _ => Err("issuer URL must start with https:// or http://".into()),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host.to_ascii_lowercase().ends_with(".localhost")
        || bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Builds a `Set-Cookie` header value for the OIDC state binding cookie.
#[must_use]
pub fn binding_cookie(value: &str, max_age: i64, is_https: bool) -> String {
    let secure = if is_https { "; Secure" } else { "" };
    format!(
        "{OIDC_COOKIE_NAME}={value}; HttpOnly; SameSite=Lax; Path=/api/oidc/callback; \
         Max-Age={max_age}{secure}"
    )
}

#[derive(Debug, Deserialize)]
pub struct Discovery {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub jwks_uri: String,
    #[serde(default)]
    pub token_endpoint_auth_methods_supported: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    id_token: Option<String>,
}

#[derive(Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Deserialize)]
struct Jwk {
    kty: String,
    #[serde(rename = "use")]
    key_use: Option<String>,
    kid: Option<String>,
    // RSA fields
    n: Option<String>,
    e: Option<String>,
    // EC fields
    crv: Option<String>,
    x: Option<String>,
    y: Option<String>,
}

#[derive(Deserialize)]
struct JwtHeader {
    alg: String,
    kid: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    Single(String),
    Multiple(Vec<String>),
}

impl Audience {
    fn contains(&self, client_id: &str) -> bool {
        match self {
            Self::Single(s) => s == client_id,
            Self::Multiple(list) => list.iter().any(|s| s == client_id),
        }
    }

    fn is_multiple(&self) -> bool {
        match self {
            Self::Single(_) => false,
            Self::Multiple(list) => list.len() > 1,
        }
    }
}

/// Verified claims from an OIDC ID token.
#[derive(Debug, Clone)]
pub struct VerifiedIdentity {
    pub issuer: String,
    pub subject: String,
    pub email: Option<String>,
    pub name: Option<String>,
}

#[derive(Deserialize)]
struct RawClaims {
    iss: String,
    sub: String,
    aud: Audience,
    azp: Option<String>,
    exp: i64,
    nbf: Option<i64>,
    iat: i64,
    nonce: Option<String>,
    email: Option<String>,
    name: Option<String>,
    preferred_username: Option<String>,
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("cannot build OIDC HTTP client: {e}"))
}

async fn read_bounded(mut res: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format!("OIDC response read failed: {e}"))?
    {
        if out.len() + chunk.len() > MAX_OIDC_RESPONSE {
            return Err("OIDC provider response is too large".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Fetches and validates the OIDC discovery document for `issuer`.
pub async fn discover(issuer: &str, allow_insecure_http: bool) -> Result<Discovery, String> {
    let url = format!(
        "{}/.well-known/openid-configuration",
        issuer.trim_end_matches('/')
    );
    let client = http_client()?;
    let res = client
        .get(&url)
        .send()
        .await
        .map_err(|_| "cannot reach OIDC discovery endpoint".to_owned())?;
    if !res.status().is_success() {
        return Err(format!(
            "OIDC discovery returned HTTP {}",
            res.status().as_u16()
        ));
    }
    let bytes = read_bounded(res).await?;
    let doc: Discovery =
        serde_json::from_slice(&bytes).map_err(|_| "invalid OIDC discovery JSON".to_owned())?;
    if doc.issuer != issuer {
        return Err("OIDC discovery issuer does not match configured issuer".into());
    }
    for ep in [
        &doc.authorization_endpoint,
        &doc.token_endpoint,
        &doc.jwks_uri,
    ] {
        let parsed =
            Url::parse(ep).map_err(|_| "invalid endpoint URL in OIDC discovery".to_owned())?;
        check_url_scheme(&parsed, allow_insecure_http)?;
    }
    Ok(doc)
}

/// Builds the provider's authorization URL with PKCE S256 parameters.
pub fn build_authorize_url(
    authorization_endpoint: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    nonce: &str,
    code_challenge: &str,
) -> Result<String, String> {
    let mut url = Url::parse(authorization_endpoint)
        .map_err(|_| "invalid authorization endpoint URL".to_owned())?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("scope", "openid email profile")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state)
        .append_pair("nonce", nonce)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.into())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenEndpointAuth {
    ClientSecretBasic,
    ClientSecretPost,
    None,
}

fn select_token_auth(
    supported: Option<&[String]>,
    has_client_secret: bool,
) -> Result<TokenEndpointAuth, String> {
    let supports = |method: &str| match supported {
        Some(methods) => methods.iter().any(|m| m == method),
        None => method == "client_secret_basic",
    };
    if has_client_secret {
        if supports("client_secret_basic") {
            Ok(TokenEndpointAuth::ClientSecretBasic)
        } else if supports("client_secret_post") {
            Ok(TokenEndpointAuth::ClientSecretPost)
        } else {
            Err("OIDC provider does not support client_secret_basic or client_secret_post".into())
        }
    } else if supports("none") {
        Ok(TokenEndpointAuth::None)
    } else {
        Err("OIDC provider does not support public clients without client_secret".into())
    }
}

fn form_urlencode_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn basic_auth_header(client_id: &str, client_secret: &str) -> String {
    let encoded_id = form_urlencode_component(client_id);
    let encoded_secret = form_urlencode_component(client_secret);
    let credentials = format!("{encoded_id}:{encoded_secret}");
    format!("Basic {}", BASE64_STANDARD.encode(credentials.as_bytes()))
}

/// Exchanges an authorization code + PKCE verifier for a verified ID token identity.
pub async fn exchange_and_verify(
    config: &OidcConfig,
    discovery: &Discovery,
    redirect_uri: &str,
    code: &str,
    code_verifier: &str,
    expected_nonce: &str,
    now_secs: i64,
) -> Result<VerifiedIdentity, String> {
    let auth_method = select_token_auth(
        discovery.token_endpoint_auth_methods_supported.as_deref(),
        !config.client_secret.is_empty(),
    )?;
    let client = http_client()?;
    let body = {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("grant_type", "authorization_code")
            .append_pair("code", code)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("code_verifier", code_verifier);
        match auth_method {
            TokenEndpointAuth::ClientSecretBasic => {}
            TokenEndpointAuth::ClientSecretPost => {
                form.append_pair("client_id", &config.client_id)
                    .append_pair("client_secret", &config.client_secret);
            }
            TokenEndpointAuth::None => {
                form.append_pair("client_id", &config.client_id);
            }
        }
        form.finish()
    };

    let mut req = client.post(&discovery.token_endpoint).header(
        reqwest::header::CONTENT_TYPE,
        "application/x-www-form-urlencoded",
    );
    if auth_method == TokenEndpointAuth::ClientSecretBasic {
        req = req.header(
            reqwest::header::AUTHORIZATION,
            basic_auth_header(&config.client_id, &config.client_secret),
        );
    }
    let res = req
        .body(body)
        .send()
        .await
        .map_err(|_| "cannot reach OIDC token endpoint".to_owned())?;
    if !res.status().is_success() {
        return Err(format!(
            "OIDC token endpoint returned HTTP {}",
            res.status().as_u16()
        ));
    }
    let bytes = read_bounded(res).await?;
    let token_res: TokenResponse =
        serde_json::from_slice(&bytes).map_err(|_| "invalid OIDC token response".to_owned())?;
    let id_token = token_res
        .id_token
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "OIDC token response did not include an id_token".to_owned())?;

    let jwks_res = client
        .get(&discovery.jwks_uri)
        .send()
        .await
        .map_err(|_| "cannot reach OIDC JWKS endpoint".to_owned())?;
    if !jwks_res.status().is_success() {
        return Err(format!(
            "OIDC JWKS endpoint returned HTTP {}",
            jwks_res.status().as_u16()
        ));
    }
    let jwks_bytes = read_bounded(jwks_res).await?;
    let jwks: Jwks =
        serde_json::from_slice(&jwks_bytes).map_err(|_| "invalid OIDC JWKS JSON".to_owned())?;

    verify_id_token(
        &id_token,
        &jwks.keys,
        &config.issuer,
        &config.client_id,
        expected_nonce,
        now_secs,
    )
}

fn verify_id_token(
    id_token: &str,
    keys: &[Jwk],
    expected_issuer: &str,
    expected_client_id: &str,
    expected_nonce: &str,
    now_secs: i64,
) -> Result<VerifiedIdentity, String> {
    let mut parts = id_token.split('.');
    let (Some(header_b64), Some(payload_b64), Some(sig_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("malformed ID token".into());
    };
    let header_bytes = URL_SAFE_NO_PAD
        .decode(header_b64)
        .map_err(|_| "invalid ID token header encoding".to_owned())?;
    let header: JwtHeader = serde_json::from_slice(&header_bytes)
        .map_err(|_| "invalid ID token header JSON".to_owned())?;
    if !matches!(header.alg.as_str(), "RS256" | "ES256") {
        return Err("unsupported ID token signing algorithm".into());
    }
    let sig = URL_SAFE_NO_PAD
        .decode(sig_b64)
        .map_err(|_| "invalid ID token signature encoding".to_owned())?;
    let signing_input = format!("{header_b64}.{payload_b64}");

    let verified = keys.iter().any(|jwk| {
        if let Some(ref use_val) = jwk.key_use
            && use_val != "sig"
        {
            return false;
        }
        if let Some(ref kid) = header.kid
            && jwk.kid.as_deref() != Some(kid.as_str())
        {
            return false;
        }
        verify_with_jwk(&header.alg, jwk, signing_input.as_bytes(), &sig)
    });
    if !verified {
        return Err("ID token signature verification failed".into());
    }

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| "invalid ID token payload encoding".to_owned())?;
    let claims: RawClaims = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "invalid ID token claims JSON".to_owned())?;

    if claims.iss != expected_issuer {
        return Err("ID token issuer mismatch".into());
    }
    if claims.sub.trim().is_empty() {
        return Err("ID token subject is empty".into());
    }
    if !claims.aud.contains(expected_client_id) {
        return Err("ID token audience mismatch".into());
    }
    if claims.aud.is_multiple() && claims.azp.is_none() {
        return Err("ID token missing azp for multiple audiences".into());
    }
    if let Some(ref azp) = claims.azp
        && azp != expected_client_id
    {
        return Err("ID token authorized party mismatch".into());
    }
    if claims.exp <= now_secs - CLOCK_SKEW_SECS {
        return Err("ID token is expired".into());
    }
    if let Some(nbf) = claims.nbf
        && now_secs + CLOCK_SKEW_SECS < nbf
    {
        return Err("ID token is not yet valid".into());
    }
    if claims.iat > now_secs + MAX_IAT_FUTURE_SECS {
        return Err("ID token iat is in the future".into());
    }
    let nonce_ok = claims
        .nonce
        .as_deref()
        .is_some_and(|n| bool::from(n.as_bytes().ct_eq(expected_nonce.as_bytes())));
    if !nonce_ok {
        return Err("ID token nonce mismatch".into());
    }

    let name = claims
        .name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| claims.preferred_username.filter(|s| !s.trim().is_empty()));

    Ok(VerifiedIdentity {
        issuer: expected_issuer.to_owned(),
        subject: claims.sub,
        email: claims.email,
        name,
    })
}

fn verify_with_jwk(alg: &str, jwk: &Jwk, message: &[u8], sig: &[u8]) -> bool {
    match alg {
        "RS256" if jwk.kty == "RSA" => {
            let (Some(n_b64), Some(e_b64)) = (&jwk.n, &jwk.e) else {
                return false;
            };
            let (Ok(n), Ok(e)) = (URL_SAFE_NO_PAD.decode(n_b64), URL_SAFE_NO_PAD.decode(e_b64))
            else {
                return false;
            };
            let pk = RsaPublicKeyComponents { n, e };
            pk.verify(&RSA_PKCS1_2048_8192_SHA256, message, sig).is_ok()
        }
        "ES256" if jwk.kty == "EC" && jwk.crv.as_deref() == Some("P-256") => {
            let (Some(x_b64), Some(y_b64)) = (&jwk.x, &jwk.y) else {
                return false;
            };
            let (Ok(x), Ok(y)) = (URL_SAFE_NO_PAD.decode(x_b64), URL_SAFE_NO_PAD.decode(y_b64))
            else {
                return false;
            };
            if x.len() > 32 || y.len() > 32 {
                return false;
            }
            let mut point = [0u8; 65];
            point[0] = 0x04;
            point[1 + (32 - x.len())..33].copy_from_slice(&x);
            point[33 + (32 - y.len())..65].copy_from_slice(&y);
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &point)
                .verify(message, sig)
                .is_ok()
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _};

    fn sign_es256(
        key: &EcdsaKeyPair,
        header: &serde_json::Value,
        claims: &serde_json::Value,
    ) -> String {
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(header).unwrap());
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let input = format!("{h}.{p}");
        let rng = SystemRandom::new();
        let sig = key.sign(&rng, input.as_bytes()).unwrap();
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()))
    }

    fn es256_jwk(key: &EcdsaKeyPair, kid: &str) -> Jwk {
        let pub_bytes = key.public_key().as_ref();
        assert_eq!(pub_bytes.len(), 65);
        assert_eq!(pub_bytes[0], 0x04);
        Jwk {
            kty: "EC".into(),
            key_use: Some("sig".into()),
            kid: Some(kid.into()),
            n: None,
            e: None,
            crv: Some("P-256".into()),
            x: Some(URL_SAFE_NO_PAD.encode(&pub_bytes[1..33])),
            y: Some(URL_SAFE_NO_PAD.encode(&pub_bytes[33..65])),
        }
    }

    #[test]
    fn es256_id_token_verifies_and_rejects_tampering() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let jwk = es256_jwk(&key, "k1");
        let now = 1_700_000_000i64;
        let header = serde_json::json!({"alg": "ES256", "kid": "k1"});
        let claims = serde_json::json!({
            "iss": "https://idp.example.org",
            "sub": "user-42",
            "aud": "nisaba",
            "exp": now + 300,
            "iat": now,
            "nonce": "nonce-123",
            "email": "person@example.org",
            "name": "Person",
        });
        let jwt = sign_es256(&key, &header, &claims);
        let id = verify_id_token(
            &jwt,
            &[jwk],
            "https://idp.example.org",
            "nisaba",
            "nonce-123",
            now,
        )
        .unwrap();
        assert_eq!(id.subject, "user-42");
        assert_eq!(id.email.as_deref(), Some("person@example.org"));

        let jwk2 = es256_jwk(&key, "k1");
        assert!(
            verify_id_token(
                &jwt,
                &[jwk2],
                "https://idp.example.org",
                "nisaba",
                "wrong-nonce",
                now
            )
            .is_err()
        );
    }

    #[test]
    fn issuer_validation_rules() {
        assert_eq!(
            validate_issuer("https://idp.example.org/", false).unwrap(),
            "https://idp.example.org/"
        );
        assert_eq!(
            validate_issuer("https://idp.example.org", false).unwrap(),
            "https://idp.example.org"
        );
        assert!(validate_issuer("http://127.0.0.1:9999", false).is_ok());
        assert!(validate_issuer("http://idp.example.org", false).is_err());
        assert!(validate_issuer("http://idp.example.org", true).is_ok());
        assert!(validate_issuer("https://idp.example.org?a=1", false).is_err());
    }

    #[test]
    #[expect(clippy::too_many_lines, reason = "table of OIDC ID token claim tests")]
    fn azp_nbf_and_exact_issuer_validation() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let jwk = es256_jwk(&key, "k1");
        let now = 1_700_000_000i64;
        let header = serde_json::json!({"alg": "ES256", "kid": "k1"});

        let verify = |claims: serde_json::Value, expected_iss: &str| {
            let jwt = sign_es256(&key, &header, &claims);
            verify_id_token(
                &jwt,
                std::slice::from_ref(&jwk),
                expected_iss,
                "nisaba",
                "n1",
                now,
            )
        };

        // Multi-audience without azp -> rejected.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": ["nisaba", "other-client"],
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_err()
        );

        // Multi-audience with wrong azp -> rejected.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": ["nisaba", "other-client"],
                    "azp": "other-client",
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_err()
        );

        // Multi-audience with matching azp -> succeeds.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": ["nisaba", "other-client"],
                    "azp": "nisaba",
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_ok()
        );

        // Single audience with wrong azp -> rejected.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": "nisaba",
                    "azp": "other-client",
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_err()
        );

        // Future nbf beyond clock skew -> rejected; within clock skew -> succeeds.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": "nisaba",
                    "exp": now + 600,
                    "nbf": now + CLOCK_SKEW_SECS + 1,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_err()
        );
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": "nisaba",
                    "exp": now + 600,
                    "nbf": now + CLOCK_SKEW_SECS,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_ok()
        );

        // Exact issuer comparison rejects trailing-slash mismatch.
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org/",
                    "sub": "u1",
                    "aud": "nisaba",
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org",
            )
            .is_err()
        );
        assert!(
            verify(
                serde_json::json!({
                    "iss": "https://idp.example.org",
                    "sub": "u1",
                    "aud": "nisaba",
                    "exp": now + 300,
                    "iat": now,
                    "nonce": "n1",
                }),
                "https://idp.example.org/",
            )
            .is_err()
        );
    }

    #[test]
    fn token_auth_selection_and_basic_encoding() {
        assert_eq!(
            select_token_auth(None, true).unwrap(),
            TokenEndpointAuth::ClientSecretBasic
        );
        let post_only = vec!["client_secret_post".to_owned()];
        assert_eq!(
            select_token_auth(Some(&post_only), true).unwrap(),
            TokenEndpointAuth::ClientSecretPost
        );
        let both = vec![
            "client_secret_post".to_owned(),
            "client_secret_basic".to_owned(),
        ];
        assert_eq!(
            select_token_auth(Some(&both), true).unwrap(),
            TokenEndpointAuth::ClientSecretBasic
        );
        let jwt_only = vec!["private_key_jwt".to_owned()];
        assert!(select_token_auth(Some(&jwt_only), true).is_err());

        let none_only = vec!["none".to_owned()];
        assert_eq!(
            select_token_auth(Some(&none_only), false).unwrap(),
            TokenEndpointAuth::None
        );
        assert!(select_token_auth(None, false).is_err());

        // RFC 6749 §2.3.1: client_id and client_secret are form-urlencoded before Base64.
        let header = basic_auth_header("id:a+b", "sec/ret=1");
        let encoded = header.strip_prefix("Basic ").unwrap();
        let decoded = String::from_utf8(BASE64_STANDARD.decode(encoded).unwrap()).unwrap();
        assert_eq!(decoded, "id%3Aa%2Bb:sec%2Fret%3D1");
    }
}
