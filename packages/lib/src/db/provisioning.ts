import { and, count, eq, gt, sql } from "drizzle-orm";
import { slugify } from "../app-urls";
import { db } from "./db";
import type { DbConnection } from "./db-connection";
import { invitation, member, organization, user } from "./schema";
import { claimOrgSlug, findUnusedOrgSlug, isOrgSlugAvailable } from "./unique-names";

export async function countUsers(): Promise<number> {
	const [row] = await db.select({ count: count() }).from(user);
	return row?.count ?? 0;
}

/**
 * Whether an unexpired, still-pending invitation exists for this address.
 *
 * Local mode admits a new account only through an invitation once the owner
 * exists, so the signup guard consults this rather than refusing every second
 * user outright. A missing invitation table (an older database) admits nobody:
 * failing closed keeps open registration off.
 */
export async function hasPendingInvitation(email: string): Promise<boolean> {
	const address = email.trim().toLowerCase();
	if (!address) return false;

	const [row] = await db
		.select({ id: invitation.id })
		.from(invitation)
		.where(
			and(
				eq(sql`lower(${invitation.email})`, address),
				eq(invitation.status, "pending"),
				gt(invitation.expiresAt, new Date()),
			),
		)
		.limit(1);

	return row !== undefined;
}

const LOCAL_ORG = {
	id: "default",
	name: "Default",
	slug: "default",
} as const;

/**
 * Local mode is single-org: every account joins the `default` organization, and
 * only the first one creates it. A second teammate signing in (invited by the
 * owner, or the first Google sign-in on a bootstrapped instance) must not insert
 * a second `default` row or lose the org-scoped brands the first user set up.
 */
export async function provisionLocalOrg(input: { userId: string }): Promise<{ orgId: string }> {
	await db.transaction(async (tx) => {
		await tx
			.insert(organization)
			.values({
				id: LOCAL_ORG.id,
				name: LOCAL_ORG.name,
				slug: LOCAL_ORG.slug,
				createdAt: new Date(),
			})
			.onConflictDoNothing({ target: organization.id });

		await tx
			.insert(member)
			.values({
				id: crypto.randomUUID(),
				organizationId: LOCAL_ORG.id,
				userId: input.userId,
				role: "admin",
				createdAt: new Date(),
			})
			.onConflictDoNothing();
	});

	return { orgId: LOCAL_ORG.id };
}

export async function ensureOrganization(input: { id: string; name: string }, conn: DbConnection = db): Promise<void> {
	const [existing] = await conn
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.id, input.id))
		.limit(1);
	if (existing) return;

	if (!(await isOrgSlugAvailable(input.id, { conn }))) {
		throw new Error(`Cannot create organization "${input.id}": another organization already answers to that name`);
	}

	const baseSlug = slugify(input.name, "organization");
	const slug = await findUnusedOrgSlug(baseSlug, conn);

	// Targeted at the id: the early return above already handles "org exists", so
	// this only absorbs a concurrent insert of the same id. Untargeted, it would
	// also swallow a slug collision and leave the brand's FK to fail instead.
	await claimOrgSlug(
		() =>
			conn
				.insert(organization)
				.values({ id: input.id, name: input.name, slug, createdAt: new Date() })
				.onConflictDoNothing({ target: organization.id }),
		`Organization "${input.id}" lost a race for its URL slug — please retry`,
	);
}

export async function provisionUmbrellaOrg(input: {
	userId: string;
	name: string;
}): Promise<{ orgId: string; slug: string }> {
	const orgId = crypto.randomUUID();

	const slug = await db.transaction(async (tx) => {
		const resolved = await findUnusedOrgSlug(slugify(input.name, "organization"), tx);
		await tx.insert(organization).values({ id: orgId, name: input.name, slug: resolved, createdAt: new Date() });
		await tx.insert(member).values({
			id: crypto.randomUUID(),
			organizationId: orgId,
			userId: input.userId,
			role: "admin",
			createdAt: new Date(),
		});
		return resolved;
	});

	return { orgId, slug };
}
