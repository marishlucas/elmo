/**
 * Auth instance for the web app.
 *
 * Created once at module scope using the shared factory from @workspace/lib,
 * with deployment-specific options injected based on DEPLOYMENT_MODE.
 *
 * This is the single source of truth for the server-side auth object.
 * All server functions, middleware, and route handlers import from here.
 */
import { getCloudAuthOptions } from "@workspace/deployment/auth-hooks/cloud";
import { getGoogleProvider } from "@workspace/deployment/auth-hooks/google";
import { getWhitelabelAuthOptions } from "@workspace/deployment/auth-hooks/whitelabel";
import { type CreateAuthOptions, createAuth } from "@workspace/lib/auth/server";
import { countUsers, hasPendingInvitation, provisionLocalOrg } from "@workspace/lib/db/provisioning";

/** Provider calls that prove the address themselves; see `isVerifiedProviderCallback`. */
const VERIFIED_PROVIDER_CALLBACKS = new Set(["/callback/google", "/callback/github", "/callback/microsoft"]);

/**
 * better-auth runs the create hook for OAuth registrations too, and by then the
 * provider has already verified the address. Matching on the endpoint path keeps
 * the exemption to social sign-in: a direct POST to /sign-up/email has a
 * different `ctx.path` and is still refused after bootstrap.
 */
function isVerifiedProviderCallback(ctx: { path?: string } | null): boolean {
	const path = ctx?.path;
	if (!path) return false;
	return [...VERIFIED_PROVIDER_CALLBACKS].some((suffix) => path.endsWith(suffix));
}

/**
 * Local mode allows ONE bootstrap signup through the sign-up endpoint, then an
 * admin adds teammates instead. The owner account is created here; everyone
 * after them arrives through an invite or a social provider, never through open
 * registration.
 *
 * `before` only guards user CREATION, so an OAuth sign-in that resolves to an
 * existing user never reaches it. When a teammate is created (invite, or a first
 * Google sign-in on a bootstrapped instance), `provisionLocalOrg` puts them in
 * the same `default` organization.
 */
function getLocalAuthOptions(): CreateAuthOptions {
	const google = getGoogleProvider();

	return {
		...(google && { socialProviders: { google } }),
		databaseHooks: {
			user: {
				create: {
					before: async (user, ctx) => {
						// An instance with no owner yet is bootstrapping: the first account is the owner.
						if ((await countUsers()) === 0) return;

						// Past bootstrap, only an invitation or a provider that verified the
						// address itself may create an account. Open email sign-up stays off.
						if (await hasPendingInvitation(user.email)) return;
						if (isVerifiedProviderCallback(ctx)) return;

						throw new Error("This instance is already bootstrapped. Ask an admin for an invitation.");
					},
					after: async (user) => {
						await provisionLocalOrg({ userId: user.id });
					},
				},
			},
		},
	};
}

function getDeploymentAuthOptions(): CreateAuthOptions | undefined {
	switch (process.env.DEPLOYMENT_MODE) {
		case "whitelabel":
			return getWhitelabelAuthOptions();
		case "demo":
			// Demo deployments authenticate only the provisioned demo user.
			return { disableSignUp: true };
		case "cloud": {
			// Full cloud auth stack (email verification, Google OAuth, Resend
			// transactional email, team invitations, disposable-domain blocking,
			// invite-only allowlist, and umbrella-org provisioning). The cloud
			// package owns the entire hook chain — this case is a single call.
			return getCloudAuthOptions();
		}
		default:
			return getLocalAuthOptions();
	}
}

export const auth = createAuth(getDeploymentAuthOptions());

// The runtime's unhandled-rejection log drops the error's `cause`.
auth.$context.catch((error: unknown) => {
	console.error("[auth] init failed:", error);
	throw error;
});
