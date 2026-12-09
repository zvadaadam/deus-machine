import { z } from "zod";
import {
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_SERVER_NAME_CHARS,
} from "../../../shared/types/preview-tunnel";

const MAX_HEADERS = 128;
const MAX_HEADER_NAME = 128;
const MAX_HEADER_VALUE = 16_384;
const PREVIEW_KEY_RE = /^[0-9a-f]{32}$/;

const grantSchema = z.object({
  port: z.number().int().min(1).max(65535),
  key: z.string().regex(PREVIEW_KEY_RE),
});

const headerTupleSchema = z.tuple([
  z.string().min(1).max(MAX_HEADER_NAME),
  z.string().max(MAX_HEADER_VALUE),
]);

const streamIdSchema = z.number().int().min(0).max(0xffff_ffff);

const boundedServerNameSchema = z
  .string()
  .max(1024)
  .transform((value) => {
    const trimmed = value.trim().slice(0, MAX_PREVIEW_SERVER_NAME_CHARS);
    return trimmed.length > 0 ? trimmed : undefined;
  })
  .optional();

export const previewHostFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("preview_register"),
    grants: z.array(grantSchema).max(MAX_PREVIEW_GRANTS),
    serverName: boundedServerNameSchema,
  }),
  z.object({
    type: z.literal("preview_grants"),
    grants: z.array(grantSchema).max(MAX_PREVIEW_GRANTS),
    seq: z.number().int().min(0).max(0xffff_ffff).optional(),
  }),
  z.object({ type: z.literal("preview_ping") }),
  z.object({
    type: z.literal("http_head"),
    streamId: streamIdSchema,
    status: z.number().int().min(100).max(599),
    headers: z.array(headerTupleSchema).max(MAX_HEADERS),
  }),
  z.object({
    type: z.literal("http_end"),
    streamId: streamIdSchema,
    error: z.string().max(512).optional(),
  }),
  z.object({
    type: z.literal("http_req_credit"),
    streamId: streamIdSchema,
    bytes: z.number().int().min(1).max(0x4000_0000),
  }),
  z.object({
    type: z.literal("ws_dial_failed"),
    dialId: z.string().min(1).max(128),
    status: z.number().int().min(400).max(599).optional(),
    reason: z.string().max(512).optional(),
  }),
]);
