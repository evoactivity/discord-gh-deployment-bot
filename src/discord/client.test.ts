import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	DiscordAPIError,
	PermissionFlagsBits,
	PermissionsBitField,
	RESTJSONErrorCodes,
	type MessageCreateOptions,
	type MessageEditOptions,
} from 'discord.js';
import { createPublisher, INVITE_PERMISSIONS, permissionProblems, type MessageChannel } from './client.ts';
import type { MessagePayload } from './messages.ts';

const payload: MessagePayload = {
	content: 'Deployment to **deploy** is waiting for approval.',
	embeds: [{ title: 't' }],
};

function discordError(code: number, status: number) {
	return new DiscordAPIError({ code, message: 'error' }, code, status, 'PATCH', '/channels/2/messages/900', {});
}

function fakeChannel(editError?: Error) {
	const sent: MessageCreateOptions[] = [];
	const edited: [string, MessageEditOptions][] = [];

	const channel: MessageChannel = {
		async send(options) {
			sent.push(options);
			return { id: '901' };
		},
		messages: {
			async edit(messageId, options) {
				if (editError) {
					throw editError;
				}

				edited.push([messageId, options]);
				return {};
			},
		},
	};

	return { channel, sent, edited };
}

describe('INVITE_PERMISSIONS', () => {
	it('matches the permissions number in the invite link', () => {
		assert.equal(INVITE_PERMISSIONS, 19_456n);
	});
});

describe('permissionProblems', () => {
	const all = new PermissionsBitField([
		PermissionFlagsBits.ViewChannel,
		PermissionFlagsBits.SendMessages,
		PermissionFlagsBits.EmbedLinks,
	]);

	it('accepts exactly the three required permissions', () => {
		assert.deepEqual(
			permissionProblems({ channelName: 'deploys', channelPermissions: all, isAdministrator: false }),
			[],
		);
	});

	it('names each missing permission', () => {
		assert.deepEqual(
			permissionProblems({
				channelName: 'deploys',
				channelPermissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
				isAdministrator: false,
			}),
			[
				'The bot is missing the Send Messages permission in #deploys',
				'The bot is missing the Embed Links permission in #deploys',
			],
		);
	});

	it('treats unknown channel permissions as all missing', () => {
		assert.equal(
			permissionProblems({ channelName: 'deploys', channelPermissions: null, isAdministrator: false }).length,
			3,
		);
	});

	it('refuses to run with Administrator', () => {
		assert.deepEqual(permissionProblems({ channelName: 'deploys', channelPermissions: all, isAdministrator: true }), [
			'The bot has the Administrator permission in this server. Remove it, the bot only needs View Channel, Send Messages and Embed Links',
		]);
	});
});

describe('createPublisher', () => {
	const ids = { guildId: '1', channelId: '2' };

	it('posts with every mention blocked and returns the message ID', async () => {
		const { channel, sent } = fakeChannel();

		assert.equal(await createPublisher(channel, ids).post(payload), '901');
		assert.deepEqual(sent, [{ ...payload, allowedMentions: { parse: [] } }]);
	});

	it('edits with every mention blocked', async () => {
		const { channel, edited } = fakeChannel();

		assert.equal(await createPublisher(channel, ids).edit('900', payload), 'edited');
		assert.deepEqual(edited, [['900', { ...payload, allowedMentions: { parse: [] } }]]);
	});

	it('reports a deleted message as missing', async () => {
		const { channel } = fakeChannel(discordError(RESTJSONErrorCodes.UnknownMessage, 404));

		assert.equal(await createPublisher(channel, ids).edit('900', payload), 'missing');
	});

	it('passes other Discord errors through', async () => {
		const { channel } = fakeChannel(discordError(RESTJSONErrorCodes.MissingPermissions, 403));

		await assert.rejects(createPublisher(channel, ids).edit('900', payload), DiscordAPIError);
	});

	it('builds a link to a message', () => {
		const { channel } = fakeChannel();

		assert.equal(createPublisher(channel, ids).messageUrl('900'), 'https://discord.com/channels/1/2/900');
	});
});
