import { z } from 'zod';

// Snowflake shared by player commands and outbox delivery references.
export const DISCORD_ID_PATTERN = /^\d{17,20}$/;
export const discordIdSchema = z.string().regex(DISCORD_ID_PATTERN);

export const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/);

export const discordLinkStateSchema = z.enum([
    'unlinked',
    'unverified',
    'verified'
]);
export type DiscordLinkState = z.infer<typeof discordLinkStateSchema>;

// Account ownership proof is independent of Discord guild membership or a role.
export const discordLinkState = (player: {
    discordId: string | null;
    verifiedBy: string | null;
}): DiscordLinkState => {
    if (player.discordId === null) return 'unlinked';
    return player.verifiedBy === null ? 'verified' : 'unverified';
};
