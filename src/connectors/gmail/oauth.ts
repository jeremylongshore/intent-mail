import { readPrivateText } from '../../security/secret-source.js';
/**
 * Gmail OAuth 2.0 Handler
 *
 * Implements OAuth 2.0 with PKCE for Gmail authentication.
 */

import { randomBytes, createHash } from 'crypto';
import type { google } from 'googleapis';
import { googleLibrary } from '../google-library.js';
import { GmailOAuthConfig, GmailTokens } from './types.js';
import { consentScopes, ConsentError, type OAuthProfile } from '../../security/oauth-consent.js';
import { guardOAuthRequest } from '../../security/provider-policy.js';
import { guardArchiveKeyAvailable } from '../../security/provider-policy.js';

// Use OAuth2Client type from googleapis to avoid version conflicts
type OAuth2Client = InstanceType<typeof google.auth.OAuth2>;

/**
 * Required Gmail API scopes
 * https://developers.google.com/gmail/api/auth/scopes
 */
export const GMAIL_SCOPES = consentScopes('gmail', 'archive');

/**
 * PKCE code verifier generator
 * Generates cryptographically random string for PKCE flow
 */
function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * PKCE code challenge generator
 * SHA256 hash of code verifier, base64url encoded
 */
function generateCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * Gmail OAuth client wrapper
 */
export class GmailOAuth {
  private oauth2Client: OAuth2Client;
  private codeVerifier?: string;
  private credentials: GmailTokens | null = null;
  private accountRefresh?: () => Promise<GmailTokens>;

  constructor(private config: GmailOAuthConfig) {
    this.oauth2Client = new (googleLibrary().auth.OAuth2)(
      config.clientId,
      config.clientSecret,
      config.redirectUri
    );
    const transport = this.oauth2Client.transporter;
    const request = transport.request.bind(transport);
    transport.request = <T>(options: Parameters<typeof transport.request>[0] = {}) => {
      guardArchiveKeyAvailable(); guardOAuthRequest();
      const adapter = options.adapter;
      const tokenRequest = /\/(token|tokeninfo)$/.test(new URL(String(options.url)).pathname);
      return request<T>({ ...options, timeout: 20000, ...(tokenRequest ? { retry: false, maxRedirects: 0 } : {}), adapter: (attempt, defaultAdapter) => {
        try { guardArchiveKeyAvailable(); guardOAuthRequest(); }
        catch (error) { attempt.retry = false; throw error; }
        return adapter ? adapter(attempt, defaultAdapter) : defaultAdapter(attempt);
      } });
    };
  }

  /**
   * Generate authorization URL with PKCE
   * User should be redirected to this URL to grant access
   */
  getAuthorizationUrl(state: string): { url: string; codeVerifier: string } {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new ConsentError('OAUTH_SESSION_INVALID');
    // Generate PKCE parameters
    this.codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(this.codeVerifier);

    const url = this.oauth2Client.generateAuthUrl({
      state,
      include_granted_scopes: false,
      access_type: 'offline', // Request refresh token
      scope: this.config.scopes,
      prompt: 'consent', // Force consent screen to get refresh token
      code_challenge: codeChallenge,
      code_challenge_method: 'S256' as NonNullable<Parameters<OAuth2Client['generateAuthUrl']>[0]>['code_challenge_method'], // PKCE SHA-256 (type not properly exported by google-auth-library)
    });

    return {
      url,
      codeVerifier: this.codeVerifier,
    };
  }

  /**
   * Exchange authorization code for tokens
   * Called after user grants access and is redirected back
   */
  async getTokensFromCode(
    code: string,
    codeVerifier: string
  ): Promise<GmailTokens> {
    const { tokens } = await this.oauth2Client.getToken({
      code,
      codeVerifier,
    });

    if (!tokens.access_token || !tokens.refresh_token) {
      throw new Error('Failed to obtain access token or refresh token');
    }

    if (!tokens.scope) tokens.scope = (await this.oauth2Client.getTokenInfo(tokens.access_token)).scopes.join(' ');
    // Calculate expiration time
    const expiresAt = new Date(
      tokens.expiry_date ?? (Date.now() + 3600 * 1000)
    ).toISOString();

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt,
      grantedScopes: tokens.scope?.split(/\s+/).filter(Boolean),
    };
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshAccessToken(refreshToken: string): Promise<GmailTokens> {
    guardOAuthRequest();
    if (this.accountRefresh) return this.accountRefresh();
    this.oauth2Client.setCredentials({
      refresh_token: refreshToken,
    });

    const { credentials } = await this.oauth2Client.refreshAccessToken();

    if (!credentials.access_token) {
      throw new Error('Failed to refresh access token');
    }

    // Calculate expiration time
    const expiresAt = new Date(
      credentials.expiry_date ?? (Date.now() + 3600 * 1000)
    ).toISOString();

    return {
      accessToken: credentials.access_token,
      refreshToken: credentials.refresh_token || refreshToken,
      expiresAt,
      grantedScopes: credentials.scope?.split(/\s+/).filter(Boolean),
    };
  }

  /**
   * Set credentials on the OAuth client
   * Used before making API calls
   */
  setCredentials(tokens: GmailTokens): void {
    this.credentials = { ...tokens };
    const expiry = Date.parse(tokens.expiresAt);
    this.oauth2Client.setCredentials({
      access_token: tokens.accessToken,
      ...(this.accountRefresh ? {} : { refresh_token: tokens.refreshToken }),
      // Google treats zero/NaN as "no expiry"; force expired tokens to refresh.
      expiry_date: Number.isFinite(expiry) ? Math.max(1, expiry) : 1,
    });
  }

  getCredentials(): GmailTokens | null { return this.credentials ? { ...this.credentials } : null; }
  bindAccountRefresh(refresh: () => Promise<GmailTokens>): void {
    this.accountRefresh = refresh;
    this.oauth2Client.forceRefreshOnFailure = true;
    this.oauth2Client.refreshHandler = async () => {
      const tokens = await refresh(); this.setCredentials(tokens);
      return { access_token: tokens.accessToken, expiry_date: Date.parse(tokens.expiresAt) };
    };
    if (this.credentials) this.setCredentials(this.credentials);
  }

  /**
   * Get the OAuth2Client instance
   * Used by Gmail API client
   */
  getClient(): OAuth2Client {
    return this.oauth2Client;
  }

  /**
   * Check if tokens are expired or about to expire
   * Returns true if tokens expire within next 5 minutes
   */
  isTokenExpired(tokens: GmailTokens): boolean {
    const expiresAt = new Date(tokens.expiresAt).getTime();
    const now = Date.now();
    const fiveMinutes = 5 * 60 * 1000;

    return !Number.isFinite(expiresAt) || expiresAt - now < fiveMinutes;
  }

  /**
   * Revoke access token
   * Called when user disconnects account
   */
  async revokeToken(accessToken: string): Promise<void> {
    await this.oauth2Client.revokeToken(accessToken);
  }
}

/**
 * Create Gmail OAuth client from config
 */
export function createGmailOAuth(config: GmailOAuthConfig): GmailOAuth {
  return new GmailOAuth(config);
}

/**
 * Get OAuth config from environment variables
 */
export function getGmailOAuthConfigFromEnv(profile: OAuthProfile = 'archive'): GmailOAuthConfig {
  const clientId = process.env.GMAIL_CLIENT_ID;
  const secretFile = process.env.GMAIL_CLIENT_SECRET_FILE;
  const clientSecret = secretFile ? readPrivateText(secretFile).trimEnd() : process.env.GMAIL_CLIENT_SECRET;
  const redirectUri = process.env.GMAIL_REDIRECT_URI || 'http://localhost:3000/oauth/callback';

  if (!clientId || !clientSecret) {
    throw new Error(
      'Missing Gmail OAuth configuration. Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET environment variables.'
    );
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    scopes: consentScopes('gmail', profile),
  };
}
