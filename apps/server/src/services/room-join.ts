/**
 * TeXML that puts one side of a bridged call into the call's room, after
 * `ensureRoom` (services/conference.ts) moved it there for a transfer or a
 * supervisor. The rep's leg is redirected to `/twiml/join-room`; the caller's
 * `<Dial>` ends as a result and its action URL answers with the same room.
 */

import { eq } from 'drizzle-orm';
import { conferenceRoomName, holdMusicWaitUrl, readHoldMusic, type CallControlResponse } from '@talkr/core';
import { schema, type DbHandle } from '@talkr/db';
import type { TelnyxVoiceProvider } from '@talkr/provider-telnyx';
import type { Config } from '../config.js';
import { promotedRoom } from './conference.js';

type CallRow = typeof schema.calls.$inferSelect;

export async function roomJoinTexml(
  deps: { dbh: DbHandle; provider: TelnyxVoiceProvider; config: Config },
  call: CallRow,
  as: 'agent' | 'customer',
): Promise<CallControlResponse> {
  const org = (
    await deps.dbh.db.select().from(schema.organizations).where(eq(schema.organizations.id, call.orgId)).limit(1)
  )[0];
  const q = `call=${call.id}`;
  return deps.provider.buildConferenceResponse({
    roomName: conferenceRoomName(call.id),
    startConferenceOnEnter: true,
    // Either side hanging up ends the call, as on the bridge it replaced.
    // A transfer flips the rep's flag off on the participant first.
    endConferenceOnExit: true,
    statusCallbackUrl: `${deps.config.PUBLIC_BASE_URL}/webhooks/telnyx/conference-status`,
    // One recording per room: the caller's side starts it.
    record: as === 'customer',
    recordingStatusCallbackUrl: `${deps.config.PUBLIC_BASE_URL}/webhooks/telnyx/recording-status?${q}`,
    waitUrl: holdMusicWaitUrl(readHoldMusic(org?.settings)),
  });
}

/** The caller of a call moved into a room, when this `<Dial>` action is that move. */
export function joinsRoom(call: CallRow | undefined): call is CallRow {
  return !!call && !call.endedAt && !!promotedRoom(call);
}
