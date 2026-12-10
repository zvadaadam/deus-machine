import { Hono } from "hono";
import {
  ARTIFACT_SANDBOX_POLICY,
  artifactContentSecurityPolicy,
  artifactPermissionsPolicy,
} from "@shared/artifacts";
import { readLocalSharedArtifactHtml } from "../services/artifacts/share";

const sharedArtifacts = new Hono();

const SANDBOX_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY),
  "Permissions-Policy": artifactPermissionsPolicy(ARTIFACT_SANDBOX_POLICY),
  "Origin-Agent-Cluster": "?1",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
} as const;

sharedArtifacts.get("/s/:shareId", async (c) => {
  const shareId = c.req.param("shareId");
  const queryVersion = c.req.query("v");
  if (queryVersion !== undefined && !/^[1-9]\d{0,6}$/.test(queryVersion)) {
    return c.text("Artifact not found", 404);
  }
  const found = await readLocalSharedArtifactHtml(
    shareId,
    queryVersion ? Number(queryVersion) : undefined
  );
  if (!found) return c.text("Artifact not found", 404);
  return c.body(found.html, 200, SANDBOX_HEADERS);
});

sharedArtifacts.get("/s/:shareId/v/:version", async (c) => {
  const shareId = c.req.param("shareId");
  const rawVersion = c.req.param("version");
  if (!/^[1-9]\d{0,6}$/.test(rawVersion)) return c.text("Artifact not found", 404);
  const found = await readLocalSharedArtifactHtml(shareId, Number(rawVersion));
  if (!found) return c.text("Artifact not found", 404);
  return c.body(found.html, 200, SANDBOX_HEADERS);
});

export default sharedArtifacts;
