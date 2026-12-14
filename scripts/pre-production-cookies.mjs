#!/usr/bin/env node
// Keeps cookies away from the dev and staging hosts (issue #447). Keepr's
// Session cookie is set for all of keepr.digital, so a signed-in browser sends
// a production Session to them, where code that has not been released runs. Two
// Transform Rules of the zone end that before either Worker runs: one removes
// Cookie from every request to them, one Set-Cookie from every answer. They
// live in the zone, not in a Worker, because a Worker here is what they guard
// against. docs/runbooks/credentials.md has the token and when to run this.
//
// Usage:
//   node scripts/pre-production-cookies.mjs            check; exits 1 on drift
//   node scripts/pre-production-cookies.mjs --apply    write what differs, then check
//
// KEEPR_ZONE_RULES_TOKEN is an owner-held token that is never printed. A rule is
// known by its `ref`; every other rule of the zone is left as it is. The two
// rules are written one after the other, so a failure can leave only the first:
// run --apply again, which writes what is still missing.
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { request as httpRequest } from "../cli/lib/http-client.mjs";
import { environmentNames } from "../src/http/environment-target.mjs";

const api = "https://api.cloudflare.com/client/v4";
const zoneName = "keepr.digital";

/**
 * `http.host` is the Host header as it was sent. Cloudflare does not say that a
 * port or a trailing dot is taken off it, so each host is matched with either.
 */
const hostNames = ["dev", "staging"].flatMap((environment) => {
  const { host } = environmentNames(environment);
  return [host, `${host}.`];
});
const expression = [
  `lower(http.host) in {${hostNames.map((name) => `"${name}"`).join(" ")}}`,
  ...hostNames.map((name) => `starts_with(lower(http.host), "${name}:")`),
].join(" or ");

/** The two rules, by the phase of the zone each belongs to. */
export const cookieRules = [
  { phase: "http_request_late_transform", header: "cookie", ref: "card_keepr_pre_production_no_cookie" },
  { phase: "http_response_headers_transform", header: "set-cookie", ref: "card_keepr_pre_production_no_set_cookie" },
].map(({ phase, header, ref }) => ({
  phase,
  rule: {
    ref,
    description: `card-keepr dev and staging: remove ${header} (KeeprDigital/card-keepr#447)`,
    expression,
    action: "rewrite",
    action_parameters: { headers: { [header]: { operation: "remove" } } },
    enabled: true,
  },
}));

async function call(token, method, path, body, fetchImpl) {
  // A header refuses such a value with an error that quotes it.
  if (!/^[\w-]+$/u.test(token)) throw new Error("the token is not one Cloudflare issues; was it pasted whole?");
  const response = await httpRequest(
    `${api}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    },
    fetchImpl,
  );
  const document = await response.json().catch(() => null);
  if (response.ok && document?.success === true) return document.result;
  const codes = Array.isArray(document?.errors) ? document.errors.map((error) => error?.code).join(",") : "?";
  const failure = new Error(`${method} ${path} failed: HTTP ${response.status} errors ${codes}`);
  throw Object.assign(failure, { status: response.status });
}

async function zoneId(token, fetchImpl) {
  const zones = await call(token, "GET", `/zones?name=${zoneName}`, undefined, fetchImpl);
  if (!Array.isArray(zones) || zones.length !== 1 || zones[0].name !== zoneName)
    throw new Error(`the token reads no single zone named ${zoneName}`);
  return zones[0].id;
}

/** The phase's ruleset, or null while the zone has none. */
async function phaseRuleset(token, zone, phase, fetchImpl) {
  try {
    return await call(token, "GET", `/zones/${zone}/rulesets/phases/${phase}/entrypoint`, undefined, fetchImpl);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

/** Whether a rule writes the header, so that it undoes a removal before it. */
function writes(rule, header) {
  return (
    rule.enabled !== false &&
    Object.entries(rule.action_parameters?.headers ?? {}).some(
      ([name, { operation }]) => name.toLowerCase() === header && operation !== "remove",
    )
  );
}

function stateOf(ruleset, rule) {
  const rules = ruleset?.rules ?? [];
  const index = rules.findIndex((candidate) => candidate.ref === rule.ref);
  if (index === -1) return { state: "missing" };
  const held = rules[index];
  const [header] = Object.keys(rule.action_parameters.headers);
  if (!Object.entries(rule).every(([key, value]) => isDeepStrictEqual(held[key], value)))
    return { state: "differs", id: held.id };
  // Rules run in order, and a later one overwrites what an earlier one did.
  const undone = rules.slice(index + 1).some((later) => writes(later, header));
  return { state: undone ? "undone by a later rule" : "in place", id: held.id };
}

/** What the zone holds of each rule: `in place`, `missing`, `differs` or `undone by a later rule`. */
export async function checkCookieRules({ token }, fetchImpl = fetch) {
  const zone = await zoneId(token, fetchImpl);
  return Promise.all(
    cookieRules.map(async ({ phase, rule }) => ({
      phase,
      ref: rule.ref,
      state: stateOf(await phaseRuleset(token, zone, phase, fetchImpl), rule).state,
    })),
  );
}

/** Write each rule that is not in place, last in its phase, then check the zone again. */
export async function applyCookieRules({ token }, fetchImpl = fetch) {
  const zone = await zoneId(token, fetchImpl);
  for (const { phase, rule } of cookieRules) {
    const ruleset = await phaseRuleset(token, zone, phase, fetchImpl);
    const { state, id } = stateOf(ruleset, rule);
    if (state === "in place") continue;
    const rulesets = `/zones/${zone}/rulesets`;
    if (ruleset === null)
      await call(token, "POST", rulesets, { name: "default", kind: "zone", phase, rules: [rule] }, fetchImpl);
    else if (state === "missing") await call(token, "POST", `${rulesets}/${ruleset.id}/rules`, rule, fetchImpl);
    else
      await call(
        token,
        "PATCH",
        `${rulesets}/${ruleset.id}/rules/${id}`,
        { ...rule, position: { after: "" } },
        fetchImpl,
      );
  }
  return checkCookieRules({ token }, fetchImpl);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const token = process.env.KEEPR_ZONE_RULES_TOKEN;
  if (args.some((arg) => arg !== "--apply") || typeof token !== "string" || token.length === 0) {
    process.stderr.write(
      "usage: node scripts/pre-production-cookies.mjs [--apply]\nKEEPR_ZONE_RULES_TOKEN holds the token.\n",
    );
    process.exit(2);
  }
  const apply = args.includes("--apply");
  try {
    const rows = await (apply ? applyCookieRules : checkCookieRules)({ token });
    for (const { state, phase, ref } of rows) process.stdout.write(`${phase}  ${ref}: ${state}\n`);
    if (rows.some(({ state }) => state !== "in place")) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(
      `${error.message}\n${apply ? "A rule may have been written: check, then apply again.\n" : ""}`,
    );
    process.exitCode = 1;
  }
}
