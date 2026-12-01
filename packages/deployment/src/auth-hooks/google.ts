/**
 * Google OAuth, shared by every deployment mode that wants it.
 *
 * better-auth mounts the callback at `{basePath}/callback/{provider}`, so the
 * authorized redirect URI is `<APP_URL>/api/auth/callback/google` — not a path
 * this repo names. The same Google client can serve several deployments: each
 * one registers its own redirect URI.
 *
 * Returns `undefined` when either half of the credential pair is missing, so a
 * deployment without Google configured offers no Google button instead of
 * failing to boot.
 */
export interface GoogleProvider {
	clientId: string;
	clientSecret: string;
}

export function getGoogleProvider(): GoogleProvider | undefined {
	const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
	const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) return undefined;

	return { clientId, clientSecret };
}
