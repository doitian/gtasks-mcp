import type { OAuthHelpers, OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ALLOWED_EMAILS?: string;
  CONSENT_SECRET?: string;
  TASKS_TIMEZONE?: string;
}

export interface AuthProps {
  email: string;
  refreshToken: string;
}

export type AuthedContext = ExecutionContext & { props?: AuthProps; auth?: OAuthResourceAuth };