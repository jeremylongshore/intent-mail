import { readPrivateText } from '../../security/secret-source.js';
import { consentScopes, ConsentError, type OAuthProfile } from '../../security/oauth-consent.js';
import { guardOAuthRequest } from '../../security/provider-policy.js';
import { guardArchiveKeyAvailable } from '../../security/provider-policy.js';
/**
 * Outlook OAuth 2.0 Client
 *
 * Microsoft Identity Platform OAuth with PKCE for secure token acquisition.
 */

import { randomBytes, createHash } from 'crypto';
import { OAuthTokens } from '../../types/account.js';

/**
 * Outlook OAuth configuration
 */
export interface OutlookOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  profile?: OAuthProfile;
  tenantId: string; // 'common', 'organizations', or specific tenant ID
}

/**
 * Get Outlook OAuth config from environment variables
 */
export function getOutlookOAuthConfigFromEnv(profile: OAuthProfile = 'archive'): OutlookOAuthConfig {
  const clientId = process.env.OUTLOOK_CLIENT_ID;
  const secretFile = process.env.OUTLOOK_CLIENT_SECRET_FILE;
  const clientSecret = secretFile ? readPrivateText(secretFile).trimEnd() : process.env.OUTLOOK_CLIENT_SECRET;
  const redirectUri = process.env.OUTLOOK_REDIRECT_URI || 'http://localhost:3000/oauth/callback';
  const tenantId = process.env.OUTLOOK_TENANT_ID || 'common';

  if (!clientId || !clientSecret) {
    throw new Error(
      'Missing Outlook OAuth credentials. Set OUTLOOK_CLIENT_ID and OUTLOOK_CLIENT_SECRET in .env'
    );
  }

  return { clientId, clientSecret, redirectUri, tenantId, profile };
}

/**
 * Outlook OAuth client
 */
export class OutlookOAuth {
  private config: OutlookOAuthConfig;
  private credentials: OAuthTokens | null = null;

  private accountRefresh?: () => Promise<OAuthTokens>;

  constructor(config: OutlookOAuthConfig) {
    if (!/^[a-zA-Z0-9.-]+$/.test(config.tenantId)) throw new ConsentError('OAUTH_CONFIGURATION');
    this.config = config;
  }

  /**
   * Generate PKCE code verifier (random string)
   */
  generateCodeVerifier(): string {
    return randomBytes(32).toString('base64url');
  }

  /**
   * Generate PKCE code challenge from verifier
   */
  generateCodeChallenge(verifier: string): string {
    return createHash('sha256').update(verifier).digest('base64url');
  }

  /**
   * Get authorization URL for user consent
   */
  getAuthorizationUrl(state: string): { url: string; codeVerifier: string } {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new ConsentError('OAUTH_SESSION_INVALID');
    const codeVerifier = this.generateCodeVerifier();
    const codeChallenge = this.generateCodeChallenge(codeVerifier);

    const params = new URLSearchParams({
      client_id: this.config.clientId,
      state,
      response_type: 'code',
      redirect_uri: this.config.redirectUri,
      scope: consentScopes('outlook', this.config.profile).join(' '),
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      response_mode: 'query',
    });

    const authUrl = `https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/authorize?${params}`;

    return { url: authUrl, codeVerifier };
  }

  /**
   * Exchange authorization code for tokens
   */
  async getTokensFromCode(code: string, codeVerifier: string): Promise<OAuthTokens> {
    guardArchiveKeyAvailable(); guardOAuthRequest();
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });

    const tokenUrl = `https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/token`;

    const response = await fetch(tokenUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    await this.checkResponse(response);

    const data = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope?: string;
    };

    guardOAuthRequest(); guardArchiveKeyAvailable();
    if (!data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new ConsentError('OAUTH_CONFIGURATION');
    const tokens: OAuthTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString(),
      grantedScopes: data.scope?.split(/\s+/).filter(Boolean),
    };

    return tokens;
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshAccessToken(refreshToken: string): Promise<OAuthTokens> {
    if (this.accountRefresh) return this.accountRefresh();
    guardArchiveKeyAvailable(); guardOAuthRequest();
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: consentScopes('outlook', this.config.profile).join(' '),
    });

    const tokenUrl = `https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/token`;

    const response = await fetch(tokenUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    await this.checkResponse(response);

    const data = (await response.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
      scope?: string;
    };

    guardOAuthRequest(); guardArchiveKeyAvailable();
    if (!data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new ConsentError('OAUTH_CONFIGURATION');
    const tokens: OAuthTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken, // Reuse old refresh token if not provided
      expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString(),
      grantedScopes: data.scope?.split(/\s+/).filter(Boolean),
    };

    return tokens;
  }

  private async checkResponse(response: Response): Promise<void> {
    if (response.ok) return;
    let code: unknown;
    try { code = (await response.json() as { error?: unknown }).error; } catch { /* No raw provider errors. */ }
    if (['invalid_grant', 'interaction_required', 'consent_required'].includes(String(code))) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
    if (response.status === 400 || response.status === 401) throw new ConsentError('OAUTH_CONFIGURATION');
    throw new Error('OAuth provider temporarily unavailable');
  }
  bindAccountRefresh(refresh: () => Promise<OAuthTokens>): void { this.accountRefresh = refresh; }

  /**
   * Set credentials for API calls
   */
  setCredentials(tokens: OAuthTokens): void {
    this.credentials = tokens;
  }

  /**
   * Get current credentials
   */
  getCredentials(): OAuthTokens | null {
    return this.credentials;
  }

  /**
   * Check if token is expired
   */
  isTokenExpired(tokens: OAuthTokens): boolean {
    const expiresAt = new Date(tokens.expiresAt);
    const now = new Date();
    const bufferMs = 5 * 60 * 1000; // 5 minute buffer

    return !Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() - now.getTime() < bufferMs;
  }

  /**
   * Get access token (throws if not set)
   */
  getAccessToken(): string {
    if (!this.credentials) {
      throw new Error('OAuth credentials not set. Call setCredentials() first.');
    }
    return this.credentials.accessToken;
  }
}

/**
 * Create Outlook OAuth client
 */
export function createOutlookOAuth(config: OutlookOAuthConfig): OutlookOAuth {
  return new OutlookOAuth(config);
}
