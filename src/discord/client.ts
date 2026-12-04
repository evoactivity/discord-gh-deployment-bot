import {
	Client,
	DiscordAPIError,
	DiscordjsError,
	DiscordjsErrorCodes,
	Events,
	GatewayIntentBits,
	PermissionFlagsBits,
	PermissionsBitField,
	RESTJSONErrorCodes,
	type MessageCreateOptions,
	type MessageEditOptions,
} from 'discord.js';
import type { Logger } from '../logger.ts';
import type { MessagePayload } from './messages.ts';

/** The only permissions the bot needs in its channel, matching the invite link's 19456. */
export const REQUIRED_PERMISSIONS = {
	'View Channel': PermissionFlagsBits.ViewChannel,
	'Send Messages': PermissionFlagsBits.SendMessages,
	'Embed Links': PermissionFlagsBits.EmbedLinks,
} as const;

export const INVITE_PERMISSIONS = new PermissionsBitField(Object.values(REQUIRED_PERMISSIONS)).bitfield;

export class DiscordSetupError extends Error {
	public readonly problems: string[];

	public constructor(problems: string[]) {
		super(`Discord setup is not right: ${problems.join('; ')}`);
		this.name = 'DiscordSetupError';
		this.problems = problems;
	}
}

export function permissionProblems({
	channelName,
	channelPermissions,
	isAdministrator,
}: {
	channelName: string;
	channelPermissions: Readonly<PermissionsBitField> | null;
	isAdministrator: boolean;
}): string[] {
	if (isAdministrator) {
		// Administrator grants everything, so the per-channel check below would always pass.
		return [
			'The bot has the Administrator permission in this server. Remove it, the bot only needs View Channel, Send Messages and Embed Links',
		];
	}

	return Object.entries(REQUIRED_PERMISSIONS)
		.filter(([, flag]) => !channelPermissions?.has(flag))
		.map(([name]) => `The bot is missing the ${name} permission in #${channelName}`);
}

export type DiscordPublisher = {
	/** Edits a message the bot posted. Returns `missing` if someone deleted it. */
	edit(messageId: string, payload: MessagePayload): Promise<'edited' | 'missing'>;
	messageUrl(messageId: string): string;
	/** Posts a new message and returns its ID. */
	post(payload: MessagePayload): Promise<string>;
};

/** The parts of a discord.js text channel the publisher uses, so tests can pass a fake. */
export type MessageChannel = {
	messages: { edit(messageId: string, options: MessageEditOptions): Promise<unknown> };
	send(options: MessageCreateOptions): Promise<{ id: string }>;
};

// Text from GitHub can contain @everyone or role mentions. Nothing the bot sends should ping anyone.
const NO_MENTIONS = { parse: [] };

export function createPublisher(
	channel: MessageChannel,
	{ channelId, guildId }: { channelId: string; guildId: string },
): DiscordPublisher {
	return {
		async edit(messageId, payload) {
			try {
				await channel.messages.edit(messageId, { ...payload, allowedMentions: NO_MENTIONS });
				return 'edited';
			} catch (error) {
				if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage) {
					return 'missing';
				}

				throw error;
			}
		},
		messageUrl: (messageId) => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`,
		async post(payload) {
			const message = await channel.send({ ...payload, allowedMentions: NO_MENTIONS });
			return message.id;
		},
	};
}

export type DiscordConnection = {
	botTag: string;
	channelName: string;
	destroy(): Promise<void>;
	guildName: string;
	publisher: DiscordPublisher;
};

/**
 * Logs in with only the Guilds intent, then checks the channel and the bot's permissions.
 * Throws DiscordSetupError, after logging out, if the channel or permissions are wrong.
 */
export async function connectDiscord({
	channelId,
	logger,
	token,
}: {
	channelId: string;
	logger: Logger;
	token: string;
}): Promise<DiscordConnection> {
	const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: NO_MENTIONS });

	client.on(Events.Warn, (message) => logger.warn({ discordMessage: message }, 'Discord warning'));
	client.on(Events.Error, (error) => logger.error({ err: error }, 'Discord client error'));
	client.on(Events.ShardDisconnect, (event) => logger.warn({ code: event.code }, 'Disconnected from Discord'));
	client.on(Events.ShardReconnecting, () => logger.info('Reconnecting to Discord'));
	client.on(Events.ShardResume, () => logger.info('Reconnected to Discord'));

	const ready = new Promise<Client<true>>((resolve) => {
		client.once(Events.ClientReady, resolve);
	});

	try {
		await client.login(token);
	} catch (error) {
		await client.destroy();

		// A malformed token fails before any request, a revoked one is refused by Discord with a 401.
		const refused =
			(error instanceof DiscordjsError && error.code === DiscordjsErrorCodes.TokenInvalid) ||
			(error instanceof DiscordAPIError && error.status === 401);

		if (refused) {
			throw new DiscordSetupError([
				'Discord refused DISCORD_TOKEN. Reset the token on the Bot tab of the Discord developer portal and update the secret',
			]);
		}

		throw error;
	}

	const readyClient = await ready;

	try {
		const channel = await client.channels.fetch(channelId).catch((error: unknown) => {
			if (error instanceof DiscordAPIError) {
				throw new DiscordSetupError([
					`The bot cannot see channel ${channelId}. Check DISCORD_CHANNEL_ID and that the bot was invited to that server (${error.message})`,
				]);
			}

			throw error;
		});

		if (channel === null || !channel.isTextBased() || channel.isDMBased()) {
			throw new DiscordSetupError([`Channel ${channelId} is not a text channel in a server`]);
		}

		const me = await channel.guild.members.fetchMe();
		const problems = permissionProblems({
			channelName: channel.name,
			channelPermissions: channel.permissionsFor(me),
			isAdministrator: me.permissions.has(PermissionFlagsBits.Administrator),
		});

		if (problems.length > 0) {
			throw new DiscordSetupError(problems);
		}

		return {
			botTag: readyClient.user.tag,
			channelName: channel.name,
			async destroy() {
				// Logging out fires discord.js's reconnect events, which would be logged as if the bot were reconnecting.
				client.removeAllListeners();
				await client.destroy();
			},
			guildName: channel.guild.name,
			publisher: createPublisher(channel, { channelId, guildId: channel.guild.id }),
		};
	} catch (error) {
		await client.destroy();
		throw error;
	}
}
