import { Message, Context, decodePayload } from "../../common/tedge";

export interface Config {
  // Deployment to evaluate, e.g. "demo"
  deployment_key?: string;
  // Target state to evaluate: "active" (default), "latest" or a version
  target_state?: string;
  // Device context sent to the server: an object (TOML table) or a JSON string
  context?: Record<string, unknown> | string;
  // Path to a JSON file with additional device context (read by poll.sh)
  context_file?: string;
  // Add the (normalized) architecture of the device to the context as "arch"
  detect_arch?: boolean | string;
  // Add the package manager of the device to the context as "package_manager"
  detect_package_manager?: boolean | string;
  // Add the ID of the OS (/etc/os-release) to the context as "os"
  detect_os?: boolean | string;
  // Add the firmware updater of the device to the context as "firmware_updater"
  detect_firmware_updater?: boolean | string;
  // Priority requested by the device. Leave empty to use the server priority
  priority?: number | string;
  // Poll interval, e.g. "24h"
  interval?: number | string;
  // Maximum delay before the first poll after the flow is installed
  startup_delay?: number | string;
  // First retry delay after a failed request (doubled on each failure)
  retry_min?: number | string;
  // Maximum number of operation requests for the same version
  max_attempts?: number | string;
  // Time after which an ASSIGNED deployment without progress is considered failed
  assigned_timeout?: number | string;
  // How often to check again whether the deployment service exists, after it
  // was not found on the tenant (never more often than interval)
  service_check_interval?: number | string;
  // Report a deployment or operation without any status change for this long
  // (warning only, nothing is requested). Empty: disabled
  in_progress_timeout?: number | string;
  // Operations which block a new deployment while they are in progress
  busy_operations?: string[] | string;
  // "client": dry run first, then request the operation if needed
  // "server": always request the operation and let the server decide
  operation_request?: string;
  // Additional query parameters used in "server" mode, e.g. "onlyIfChanged=true"
  server_query?: string;
  // Allow requesting operations for target states other than "active"
  allow_preview?: boolean | string;
  // Publish events describing what the flow is doing: "off", "changes" or "all"
  events?: string;
  // External id of the device (used to spread the polls of a fleet)
  device_id?: string;
  topic_root?: string;
  debug?: boolean | string;
}

export interface FlowContext extends Context {
  config: Config;
}

export const BASE_PATH = "/c8y/service/deployment-device-proxy/deployments";
export const TOPIC_PREFIX = "tedge-flows/c8y-deploy-poll";
export const EVENT_TYPE = "c8y_DeploymentPoll";
export const FLOW_NAME = "c8y-deploy-poll";
export const SERVICE_NAME = "deployment-device-proxy";

const KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const IN_FLIGHT_STATES = ["ASSIGNED", "PENDING", "CONFIRMED", "IN_PROGRESS"];

// How long to wait for the retained messages and the context file after startup
const STARTUP_GRACE_MS = 5_000;
const CONTEXT_WAIT_MS = 30_000;
// How long a request can stay unanswered before a new dry run is scheduled
const RESPONSE_TIMEOUT_MS = 5 * 60_000;
// Time window in which poll.sh may execute an operation request
const CREATE_TTL_MS = 10 * 60_000;
// How long a deployment can stay PENDING, CONFIRMED or IN_PROGRESS without its
// command, before the state is considered orphaned (its final state was lost)
const ORPHAN_GRACE_MS = 2 * 60_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Phase = "dry" | "create" | "server";

/** Request published (retained) for poll.sh */
export interface RequestSpec {
  due: number; // epoch seconds
  expires: number; // epoch seconds, 0 = never
  id: string;
  path: string;
  body: string;
}

/** Result printed by poll.sh */
export interface Evaluation {
  id: string;
  ok: boolean;
  // HTTP status code of a failed request, if known
  status?: number;
  // Cumulocity error code of a failed request, e.g. "microservice/Not Found"
  code?: string;
  error?: string;
  available?: boolean;
  version?: string;
  priority?: number;
  reason?: string;
  operationCreated?: boolean;
}

/** c8y_DeploymentState_<key>: the version assigned to the device, and its progress */
export interface DeploymentState {
  deploymentKey?: string;
  version?: string;
  assignedAt?: string;
  state?: string;
  updatedAt?: string;
  [field: string]: unknown;
}

/** c8y_Deployment_<key>: the deployment the device belongs to, and the version it runs */
export interface DeploymentMembership {
  deploymentKey?: string;
  priority?: number;
  installedVersion?: string;
  installedAt?: string;
  [field: string]: unknown;
}

/** Retained state owned by this flow */
export interface PollState {
  version?: string;
  attempts?: number;
  requestedAt?: string;
  lastPollAt?: string;
  lastRequestId?: string;
  failures?: number;
  priority?: number;
  // Signature of the last published event (used by events = "changes")
  lastEvent?: string;
  // Last reported deployment result: "<version>|<state>|<updatedAt>"
  reportedResult?: string;
  // Whether the deployment service exists on the tenant (unknown until the
  // first response). While it is "unavailable", it is only checked every
  // service_check_interval, and once after each start of the flow
  service?: "available" | "unavailable";
  // Whether the deployment exists (false until it is created on the tenant)
  deploymentFound?: boolean;
}

export type EventMode = "off" | "changes" | "all";

// Device context keys detected by poll.sh, and the option which enables each
const DETECTED_KEYS = [
  ["arch", "detect_arch"],
  ["package_manager", "detect_package_manager"],
  ["os", "detect_os"],
  ["firmware_updater", "detect_firmware_updater"],
] as const satisfies readonly (readonly [string, keyof Config])[];

type DetectedKey = (typeof DETECTED_KEYS)[number][0];

export interface Settings {
  key: string;
  targetState: string;
  interval: number; // ms
  startupDelay: number; // ms
  retryMin: number; // ms
  maxAttempts: number;
  assignedTimeout: number; // ms
  serviceCheckInterval: number; // ms
  inProgressTimeout: number; // ms, 0 = disabled
  busyOperations: string[];
  mode: "client" | "server";
  serverQuery: string;
  allowPreview: boolean;
  // Detected context keys to send, e.g. "arch"
  detect: DetectedKey[];
  events: EventMode;
  deviceId: string;
  topicRoot: string;
  waitForContext: boolean;
  debug: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isEnabled(value: boolean | string | undefined): boolean {
  return value === true || value === "true";
}

/**
 * Return the value, or undefined if it is not set. Params which are not set
 * are substituted with "null"
 */
function valueOrUndefined(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = `${value}`.trim();
  return trimmed === "" || trimmed === "null" ? undefined : trimmed;
}

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parse a duration such as "24h", "5m", "30s" or a number of seconds, to milliseconds
 */
export function parseDuration(
  value: number | string | undefined,
  fallback: number,
): number {
  const text = valueOrUndefined(value);
  if (text === undefined) {
    return fallback;
  }
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!match) {
    return fallback;
  }
  return Math.round(parseFloat(match[1]) * UNITS[match[2] ?? "s"]);
}

function parseInteger(value: unknown): number | undefined {
  const text = valueOrUndefined(value);
  if (text === undefined || !/^\d+$/.test(text)) {
    return undefined;
  }
  return parseInt(text, 10);
}

export const DEFAULT_BUSY_OPERATIONS = [
  "device_profile",
  "firmware_update",
  "software_update",
  "config_update",
];

function parseList(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => `${v}`.trim()).filter((v) => v !== "");
  }
  const text = valueOrUndefined(value);
  if (text === undefined) {
    return fallback;
  }
  return text
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

function parseEventMode(value: unknown): EventMode {
  const mode = valueOrUndefined(value);
  return mode === "changes" || mode === "all" ? mode : "off";
}

export function getSettings(config: Config = {}): Settings {
  const mode =
    valueOrUndefined(config.operation_request) === "server"
      ? "server"
      : "client";
  return {
    key: valueOrUndefined(config.deployment_key) ?? "",
    targetState: valueOrUndefined(config.target_state) ?? "active",
    interval: parseDuration(config.interval, 86_400_000),
    startupDelay: parseDuration(config.startup_delay, 300_000),
    retryMin: parseDuration(config.retry_min, 300_000),
    maxAttempts: parseInteger(config.max_attempts) ?? 3,
    assignedTimeout: parseDuration(config.assigned_timeout, 3_600_000),
    serviceCheckInterval: parseDuration(
      config.service_check_interval,
      3_600_000,
    ),
    inProgressTimeout: parseDuration(config.in_progress_timeout, 0),
    busyOperations: parseList(config.busy_operations, DEFAULT_BUSY_OPERATIONS),
    mode,
    serverQuery: (valueOrUndefined(config.server_query) ?? "").replace(
      /^[?&]+/,
      "",
    ),
    allowPreview: isEnabled(config.allow_preview),
    detect: DETECTED_KEYS.filter(([, option]) => isEnabled(config[option])).map(
      ([key]) => key,
    ),
    events: parseEventMode(config.events),
    deviceId: valueOrUndefined(config.device_id) ?? "",
    topicRoot: valueOrUndefined(config.topic_root) ?? "te",
    waitForContext: valueOrUndefined(config.context_file) !== undefined,
    debug: isEnabled(config.debug),
  };
}

export function isValidKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function topics(settings: Settings) {
  const { key, topicRoot } = settings;
  return {
    request: `${TOPIC_PREFIX}/${key}/request`,
    state: `${TOPIC_PREFIX}/${key}/state`,
    reset: `${TOPIC_PREFIX}/${key}/reset`,
    response: `${TOPIC_PREFIX}/${key}/response`,
    context: `${TOPIC_PREFIX}/${key}/context`,
    detect: `${TOPIC_PREFIX}/${key}/detect`,
    membership: `${topicRoot}/device/main///twin/c8y_Deployment_${key}`,
    deploymentState: `${topicRoot}/device/main///twin/c8y_DeploymentState_${key}`,
    event: `${topicRoot}/device/main///e/${EVENT_TYPE}`,
  };
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

function toObject(value: unknown, source: string): Record<string, unknown> {
  if (value === undefined || value === null || value === "") {
    return {};
  }
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      console.warn(`Ignoring invalid JSON in the device context`, { source });
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`Ignoring device context which is not an object`, { source });
    return {};
  }
  return parsed as Record<string, unknown>;
}

// Normalized architecture names, e.g. "aarch64" => "arm64"
const ARCHITECTURES: [RegExp, string][] = [
  [/^(amd64|x86_64)$/, "amd64"],
  // armv8l: 32-bit kernel (or process) on a 64-bit CPU
  [/^armv8l$/, "armv7"],
  [/^(arm64|aarch64|arm64e|armv8.*)$/, "arm64"],
  [/^(armhf|armv7.*)$/, "armv7"],
  [/^(armel|armv6.*|armv5.*)$/, "armv6"],
  [/^(i386|i686|i586)$/, "386"],
  [/^riscv64$/, "riscv64"],
];

/**
 * Return the normalized architecture, or undefined if it is not known. A dpkg
 * "<os>-<cpu>" architecture (e.g. "musl-linux-arm64") is reduced to the cpu
 */
function knownArch(value: unknown): string | undefined {
  const raw = valueOrUndefined(value)?.toLowerCase();
  if (raw === undefined) {
    return undefined;
  }
  for (const candidate of [raw, raw.substring(raw.lastIndexOf("-") + 1)]) {
    for (const [pattern, arch] of ARCHITECTURES) {
      if (pattern.test(candidate)) {
        return arch;
      }
    }
  }
  return undefined;
}

// Architecture names of a package manager which differ from the common ones:
// Alpine's armhf is ARMv6 (its ARMv7 is armv7), while Debian's armhf is ARMv7
const OS_ARCHITECTURES: Record<string, Record<string, string>> = {
  apk: { armhf: "armv6", x86: "386" },
};

// Architectures of packages which run on any CPU (opkg)
const ANY_ARCHITECTURE = ["all", "any", "noarch"];

/**
 * Split the OS architecture detected by poll.sh, "<tool>:<architectures>"
 * (e.g. "apk:armv7"), into the tool and its architectures in order of priority
 */
function parseOsArch(value: unknown): { tool: string; archs: string[] } {
  const raw = valueOrUndefined(value)?.toLowerCase() ?? "";
  const separator = raw.indexOf(":");
  return {
    tool: separator < 0 ? "" : raw.substring(0, separator),
    archs: raw
      .substring(separator + 1)
      .split(/\s+/)
      .filter((arch) => arch !== "" && !ANY_ARCHITECTURE.includes(arch)),
  };
}

/**
 * Return the normalized architecture of the OS, or undefined if none of the
 * architectures reported by its package manager is known
 */
function knownOsArch(value: unknown): string | undefined {
  const { tool, archs } = parseOsArch(value);
  for (const arch of archs) {
    const known = OS_ARCHITECTURES[tool]?.[arch] ?? knownArch(arch);
    if (known !== undefined) {
      return known;
    }
  }
  return undefined;
}

/**
 * Normalize an architecture reported by dpkg or uname. Unknown values are
 * returned as is
 */
export function normalizeArch(value: unknown): string | undefined {
  const raw = valueOrUndefined(value)?.toLowerCase();
  if (raw === undefined) {
    return undefined;
  }
  const arch = knownArch(raw);
  if (arch === undefined) {
    console.warn("Unknown architecture, using it as is", { arch: raw });
  }
  return arch ?? raw;
}

// Package tools found by poll.sh, in order of preference, and the software type
// of the thin-edge.io plugin which installs their packages. dpkg comes first, as
// e.g. rpm can be installed on Debian as a tool without being the system's
// package manager
const PACKAGE_MANAGERS: [string, string][] = [
  ["dpkg", "apt"],
  ["apk", "apk"],
  ["opkg", "opkg"],
  ["rpm", "rpm"],
];

// Firmware update tools found by poll.sh, in order of preference, and the name
// of the firmware updater
const FIRMWARE_UPDATERS: [string, string][] = [
  ["rugix-ctrl", "rugix"],
  ["mender-update", "mender"],
  ["mender", "mender"],
  ["rauc", "rauc"],
  ["swupdate", "swupdate"],
];

/**
 * Return the first known tool of a space separated list of tools found by
 * poll.sh, mapped to its name
 */
function firstTool(
  value: unknown,
  tools: [string, string][],
): string | undefined {
  const found = (valueOrUndefined(value) ?? "").toLowerCase().split(/\s+/);
  return tools.find(([tool]) => found.includes(tool))?.[1];
}

/**
 * Return the firmware updater of the device from the firmware update tools
 * found by poll.sh (space separated), or undefined if none is known
 */
export function firmwareUpdater(value: unknown): string | undefined {
  return firstTool(value, FIRMWARE_UPDATERS);
}

/**
 * Return the package manager of the device from the package tools found by
 * poll.sh (space separated), or undefined if none is known
 */
export function packageManager(value: unknown): string | undefined {
  return firstTool(value, PACKAGE_MANAGERS);
}

/**
 * Device context detected by poll.sh, e.g.
 * {"machine":"aarch64","os_arch":"dpkg:arm64","pkg":"dpkg"}.
 * The architecture of the OS (os_arch, from the package manager) is preferred
 * over the kernel one (uname -m), as a 64-bit kernel can run a 32-bit OS (e.g.
 * Raspberry Pi OS 32-bit)
 */
export function detectedContext(line: string): Record<string, string> {
  let detected: any;
  try {
    detected = JSON.parse(line);
  } catch {
    return {};
  }
  const arch =
    knownOsArch(detected?.os_arch) ??
    knownArch(detected?.machine) ??
    normalizeArch(parseOsArch(detected?.os_arch).archs[0]) ??
    normalizeArch(detected?.machine);
  const values: Record<DetectedKey, string | undefined> = {
    arch,
    package_manager: packageManager(detected?.pkg),
    os: valueOrUndefined(detected?.os)?.toLowerCase(),
    firmware_updater: firmwareUpdater(detected?.fw),
  };
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;
}

/**
 * The detected values enabled by the settings
 */
function enabledDetection(
  settings: Settings,
  detected: Record<string, string> = {},
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(detected).filter(([key]) =>
      settings.detect.includes(key as DetectedKey),
    ),
  );
}

/**
 * Build the evaluate request body. Later sources override earlier ones:
 * the detected context, the context param, the context file and the priority param
 */
export function buildBody(
  contextParam: unknown,
  contextFile: unknown,
  priority: unknown,
  detected: Record<string, string> = {},
): string {
  const body: Record<string, unknown> = {};
  for (const [source, value] of [
    ["detected", detected],
    ["context", contextParam],
    ["context_file", contextFile],
  ]) {
    for (const [key, item] of Object.entries(toObject(value, `${source}`))) {
      if (key === "priority") {
        console.warn(
          "Ignoring 'priority' in the device context, use the priority param",
        );
        continue;
      }
      if (typeof item !== "string") {
        console.warn("Ignoring device context value which is not a string", {
          key,
        });
        continue;
      }
      body[key] = item;
    }
  }
  const prio = parseInteger(priority);
  if (prio !== undefined) {
    body.priority = prio;
  }
  return JSON.stringify(body);
}

export function buildPath(settings: Settings, phase: Phase): string {
  const base = `${BASE_PATH}/${settings.key}/targetstates/${encodeURIComponent(settings.targetState)}/evaluate`;
  const query: string[] = [];
  if (phase === "create" || phase === "server") {
    query.push("createOperation=true");
  }
  if (phase === "server" && settings.serverQuery) {
    query.push(settings.serverQuery);
  }
  return query.length ? `${base}?${query.join("&")}` : base;
}

export function phaseOf(path: string, settings: Settings): Phase {
  if (!/[?&]createOperation=true(&|$)/.test(path)) {
    return "dry";
  }
  return settings.mode === "server" ? "server" : "create";
}

export function formatRequest(spec: RequestSpec): string {
  return `${spec.due} ${spec.expires} ${spec.id} ${spec.path} ${spec.body}`;
}

function isSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

/**
 * Parse "<due> <expires> <id> <path> <body>". The body is the rest of the line.
 * The line is split without a regular expression, to avoid slow matching
 * (backtracking) on unexpected input
 */
export function parseRequest(line: string): RequestSpec | undefined {
  const text = line.trim();
  const tokens: string[] = [];
  let pos = 0;
  while (tokens.length < 4) {
    while (pos < text.length && isSpace(text[pos])) {
      pos++;
    }
    const start = pos;
    while (pos < text.length && !isSpace(text[pos])) {
      pos++;
    }
    if (pos === start) {
      return undefined;
    }
    tokens.push(text.substring(start, pos));
  }
  const [due, expires, id, path] = tokens;
  if (!/^\d+$/.test(due) || !/^\d+$/.test(expires)) {
    return undefined;
  }
  const body = text.substring(pos).trim();
  return {
    due: parseInt(due, 10),
    expires: parseInt(expires, 10),
    id,
    path,
    body: body === "" ? "{}" : body,
  };
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

/**
 * 32-bit FNV-1a hash, used to derive a stable per-device poll slot
 */
export function hash(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * The next time (ms) after now at which this device polls. Each device uses a
 * fixed offset within the interval, so polls are spread over the fleet and
 * stable across restarts
 */
export function nextSlot(now: number, settings: Settings): number {
  const { interval, deviceId, key } = settings;
  const offset = hash(`${deviceId}:${key}`) % interval;
  let next = Math.floor((now - offset) / interval) * interval + offset;
  while (next <= now) {
    next += interval;
  }
  return next;
}

/**
 * First poll after the flow is installed: within the startup delay
 */
export function startupDue(now: number, settings: Settings): number {
  const { startupDelay, deviceId, key } = settings;
  if (startupDelay <= 0) {
    return now;
  }
  return now + (hash(`startup:${deviceId}:${key}`) % startupDelay);
}

export function backoffDelay(failures: number, settings: Settings): number {
  const delay = settings.retryMin * Math.pow(2, Math.max(0, failures - 1));
  return Math.min(delay, settings.interval);
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/**
 * Parse the result line printed by poll.sh
 */
export function parseEvaluation(line: string): Evaluation | undefined {
  let result: any;
  try {
    result = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!result || typeof result.id !== "string") {
    return undefined;
  }
  if (!result.ok) {
    const error = `${result.error ?? ""}`;
    const match = error.match(/HTTP (?:client |server )?error: (\d{3})/);
    return {
      id: result.id,
      ok: false,
      status: match ? parseInt(match[1], 10) : undefined,
      code: errorCode(error),
      error,
    };
  }
  let response: any;
  try {
    response =
      typeof result.response === "string"
        ? JSON.parse(result.response)
        : result.response;
  } catch {
    return { id: result.id, ok: false, error: "Invalid JSON response" };
  }
  if (!response || typeof response !== "object") {
    return { id: result.id, ok: false, error: "Empty response" };
  }
  const available = response.available === true;
  const version =
    response.version === undefined || response.version === null
      ? undefined
      : `${response.version}`;
  return {
    id: result.id,
    ok: true,
    available: available && version !== undefined,
    version,
    priority:
      typeof response.priority === "number" ? response.priority : undefined,
    reason: response.reason,
    operationCreated:
      typeof response.operationCreated === "boolean"
        ? response.operationCreated
        : undefined,
  };
}

/**
 * Cumulocity error code from the JSON body of an error response, e.g.
 * {"error":"microservice/Not Found","message":"Microservice ... not found."}
 */
export function errorCode(error: string): string | undefined {
  const match = error.match(/"error"\s*:\s*"([^"\\]{1,100})"/);
  return match ? match[1] : undefined;
}

/**
 * The deployment service (microservice) is not subscribed on the tenant. A
 * missing deployment is reported by the service itself ("deployment/notFound")
 */
export function isServiceMissing(evaluation: Evaluation): boolean {
  return (
    !evaluation.ok &&
    evaluation.status === 404 &&
    (evaluation.code ?? "").toLowerCase().startsWith("microservice/")
  );
}

export function isDeploymentMissing(evaluation: Evaluation): boolean {
  return (
    !evaluation.ok &&
    evaluation.status === 404 &&
    evaluation.code === "deployment/notFound"
  );
}

/**
 * Whether the deployment service answered the request, or undefined if this is
 * not known (e.g. a connection error)
 */
export function serviceStatus(
  evaluation: Evaluation,
): PollState["service"] | undefined {
  if (isServiceMissing(evaluation)) {
    return "unavailable";
  }
  if (evaluation.ok || isDeploymentMissing(evaluation)) {
    return "available";
  }
  return undefined;
}

/**
 * Transport errors, server errors and rejected credentials can be fixed by
 * trying again later. Other client errors (e.g. unknown deployment) cannot
 */
export function isRetryable(evaluation: Evaluation): boolean {
  const { status } = evaluation;
  return (
    status === undefined ||
    status >= 500 ||
    status === 401 ||
    status === 408 ||
    status === 429
  );
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/** A command of the main device which is not finished yet */
export interface ActiveCommand {
  operation: string;
  cmdId: string;
  status: string;
  // Last time the status changed (as seen by this flow)
  changedAt: string;
  deploymentKey?: string;
  version?: string;
}

/** What the flow knows about the device */
export interface Twins {
  membership?: DeploymentMembership;
  state?: DeploymentState;
  // Active commands, keyed by topic
  commands?: Record<string, ActiveCommand>;
  // Reason of the last failed command of this deployment
  failure?: { version?: string; reason?: string };
  // Last command of this deployment (in any status), and when it was seen
  lastCommand?: { version?: string; seenAt: string };
  // Last time a command of this deployment finished (or was cleared)
  commandEndedAt?: string;
  // Time since when the commands are tracked (the retained commands are
  // received when the flow starts)
  trackedSince?: string;
}

const FINAL_STATUSES = ["successful", "failed"];

/**
 * Update the active commands from a command message. Return true if the set of
 * active commands changed
 */
export function trackCommand(
  twins: Twins,
  topic: string,
  payload: string,
  settings: Settings,
  time: Date,
): boolean {
  // <root>/device/main///cmd/<operation>/<cmd_id>
  const prefix = `${settings.topicRoot}/device/main///cmd/`;
  if (!topic.startsWith(prefix)) {
    return false;
  }
  const [operation, cmdId] = topic.substring(prefix.length).split("/");
  if (!operation || !cmdId) {
    return false;
  }
  let command: any;
  try {
    command = payload.trim() === "" ? undefined : JSON.parse(payload);
  } catch {
    command = undefined;
  }
  const status = typeof command?.status === "string" ? command.status : "";
  if (
    status &&
    command?.deployment?.key === settings.key &&
    !cmdId.startsWith("sub:")
  ) {
    twins.lastCommand = {
      version:
        command.deployment.version !== undefined
          ? `${command.deployment.version}`
          : undefined,
      seenAt: time.toISOString(),
    };
  }
  // The commands of this deployment are always tracked, as they show whether
  // the deployment state is still backed by a running command
  const commands = (twins.commands ??= {});
  const previous = commands[topic];
  const own =
    command?.deployment?.key === settings.key && !cmdId.startsWith("sub:");
  if (!settings.busyOperations.includes(operation) && !own && !previous) {
    return false;
  }
  if (!previous && isOwnInstallation(operation, command, twins, time)) {
    return false;
  }
  if (
    status === "failed" &&
    command?.deployment?.key === settings.key &&
    typeof command?.reason === "string"
  ) {
    twins.failure = {
      version:
        command.deployment.version !== undefined
          ? `${command.deployment.version}`
          : undefined,
      reason: command.reason,
    };
  }
  if (!status || FINAL_STATUSES.includes(status)) {
    if (!previous) {
      return false;
    }
    if (previous.deploymentKey === settings.key) {
      twins.commandEndedAt = time.toISOString();
    }
    delete commands[topic];
    return true;
  }
  const deployment = command?.deployment;
  commands[topic] = {
    operation,
    cmdId,
    status,
    changedAt:
      previous && previous.status === status
        ? previous.changedAt
        : time.toISOString(),
    deploymentKey:
      typeof deployment?.key === "string" ? deployment.key : undefined,
    version:
      deployment?.version !== undefined ? `${deployment.version}` : undefined,
  };
  return !previous || previous.status !== status;
}

/**
 * Return true if the command is the software update which installs (or updates)
 * this flow, and it is seen when the flow starts. The flow is loaded while that
 * command is still running, so its final status can arrive before the flow
 * receives messages, and it would then block the deployment forever. A running
 * flow keeps treating an update of itself as busy
 */
export function isOwnInstallation(
  operation: string,
  command: any,
  twins: Twins,
  time: Date,
): boolean {
  if (operation !== "software_update" || !Array.isArray(command?.updateList)) {
    return false;
  }
  const since = Date.parse(twins.trackedSince ?? "");
  if (!isNaN(since) && time.getTime() - since > STARTUP_GRACE_MS) {
    return false;
  }
  return command.updateList.some(
    (update: any) =>
      update?.type === "flow" &&
      Array.isArray(update.modules) &&
      update.modules.some(
        (module: any) =>
          typeof module?.name === "string" &&
          (module.name === FLOW_NAME || module.name.endsWith(`/${FLOW_NAME}`)),
      ),
  );
}

/**
 * Return true if a command for the version was seen at or after the given time
 * (epoch milliseconds), e.g. the command of an operation that was just requested
 */
export function commandSince(
  twins: Twins,
  version: string,
  since: number,
): boolean {
  const { lastCommand } = twins;
  if (!lastCommand || lastCommand.version !== version) {
    return false;
  }
  const seenAt = Date.parse(lastCommand.seenAt);
  return !isNaN(seenAt) && seenAt >= since;
}

export function activeCommands(twins: Twins): ActiveCommand[] {
  return Object.values(twins.commands ?? {});
}

/**
 * The device is busy if a deployment is in progress, or another operation which
 * could conflict with a deployment is being executed
 */
export function isBusy(
  twins: Twins,
  poll: PollState,
  settings: Settings,
  now: number,
): boolean {
  return (
    inFlight(twins, poll, settings, now) || activeCommands(twins).length > 0
  );
}

/**
 * Return true if the deployment state shows that a deployment is in progress.
 * An ASSIGNED state expires after assigned_timeout, as the operation normally
 * arrives within seconds. Any later state is reported by c8y-deploy-status from
 * the command of the deployment, so it is ignored once the command is gone:
 * its final state was lost (e.g. c8y-deploy-status was replaced or stopped
 * while the command was running), and would otherwise block the deployment
 * forever
 */
function inFlight(
  twins: Twins,
  poll: PollState,
  settings: Settings,
  now: number,
): boolean {
  const { state } = twins;
  if (!state?.state || !IN_FLIGHT_STATES.includes(state.state)) {
    return false;
  }
  if (state.state === "ASSIGNED") {
    return !isStaleAssignment(state, poll, now, settings);
  }
  return !isOrphaned(twins, settings, now);
}

/**
 * Return true if the deployment state is PENDING, CONFIRMED or IN_PROGRESS, but
 * no command of the deployment has been running for ORPHAN_GRACE_MS. The grace
 * period covers the short time between the end of the command and its final
 * state, and the retained commands which are received after a restart
 */
export function isOrphaned(
  twins: Twins,
  settings: Settings,
  now: number,
): boolean {
  const { state } = twins;
  if (
    !state?.state ||
    state.state === "ASSIGNED" ||
    !IN_FLIGHT_STATES.includes(state.state)
  ) {
    return false;
  }
  if (activeCommands(twins).some((c) => c.deploymentKey === settings.key)) {
    return false;
  }
  const times = [
    state.updatedAt,
    twins.lastCommand?.seenAt,
    twins.commandEndedAt,
    twins.trackedSince,
  ]
    .map((value) => Date.parse(value ?? ""))
    .filter((value) => !isNaN(value));
  return times.length > 0 && now - Math.max(...times) > ORPHAN_GRACE_MS;
}

export type ScheduleOutcome =
  | "not_available"
  | "in_sync"
  | "in_progress"
  | "device_busy"
  | "stuck"
  | "preview"
  | "not_created"
  | "service_unavailable"
  | "deployment_not_found"
  | "request_error";

export type Decision =
  | { action: "create"; version: string }
  | { action: "assigned"; version: string }
  | {
      action: "schedule";
      outcome: ScheduleOutcome;
      reason: string;
      version?: string;
      // Status of the deployment or operation which is in progress
      state?: string;
      // Operation which is in progress (if it is not this deployment)
      operation?: string;
      // Last status change of the deployment or operation in progress
      since?: string;
    }
  | { action: "backoff"; reason: string }
  | { action: "give-up"; version: string; reason: string };

function isStaleAssignment(
  state: DeploymentState,
  poll: PollState,
  now: number,
  settings: Settings,
): boolean {
  // The operation might have been requested again for the same version, which
  // leaves the deployment state unchanged
  const times = [state.updatedAt, poll.requestedAt]
    .map((value) => Date.parse(value ?? ""))
    .filter((value) => !isNaN(value));
  if (times.length === 0) {
    return true;
  }
  return now - Math.max(...times) > settings.assignedTimeout;
}

function isPreview(settings: Settings): boolean {
  return settings.targetState.toLowerCase() !== "active";
}

/**
 * Decide what to do with the result of an evaluate request
 */
export function decide(
  evaluation: Evaluation,
  phase: Phase,
  twins: Twins,
  poll: PollState,
  settings: Settings,
  now: number,
): Decision {
  if (!evaluation.ok) {
    if (isServiceMissing(evaluation)) {
      return {
        action: "schedule",
        outcome: "service_unavailable",
        reason: `service ${SERVICE_NAME} not found`,
      };
    }
    if (isDeploymentMissing(evaluation)) {
      return {
        action: "schedule",
        outcome: "deployment_not_found",
        reason: `deployment ${settings.key} not found`,
      };
    }
    if (!isRetryable(evaluation)) {
      return {
        action: "schedule",
        outcome: "request_error",
        reason: `request failed: ${evaluation.error ?? ""}`,
      };
    }
    return { action: "backoff", reason: evaluation.error ?? "request failed" };
  }
  if (!evaluation.available || evaluation.version === undefined) {
    return {
      action: "schedule",
      outcome: "not_available",
      reason: `not available: ${evaluation.reason ?? "unknown"}`,
    };
  }
  const version = evaluation.version;

  if (isPreview(settings) && !settings.allowPreview) {
    return {
      action: "schedule",
      outcome: "preview",
      reason: `preview of ${settings.targetState}: ${version}`,
      version,
    };
  }

  // The operation was requested
  if (phase === "create") {
    return { action: "assigned", version };
  }
  if (phase === "server") {
    return evaluation.operationCreated === true
      ? { action: "assigned", version }
      : {
          action: "schedule",
          outcome: "not_created",
          reason: `no operation created for ${version}`,
          version,
        };
  }

  // Dry run
  const { membership, state } = twins;
  const busy = inProgress(twins, poll, settings, now);
  if (busy) {
    return busy;
  }
  if (membership?.installedVersion === version) {
    return {
      action: "schedule",
      outcome: "in_sync",
      reason: `in sync: ${version}`,
      version,
    };
  }
  const attempts = poll.version === version ? (poll.attempts ?? 0) : 0;
  if (attempts >= settings.maxAttempts) {
    return {
      action: "give-up",
      version,
      reason: `${attempts} attempts failed for ${version}`,
    };
  }
  return { action: "create", version };
}

/**
 * Return a decision if a deployment or another operation is in progress. A new
 * operation is never requested while the device is busy, however long it takes.
 * If nothing changed for longer than in_progress_timeout, it is reported as stuck
 */
function inProgress(
  twins: Twins,
  poll: PollState,
  settings: Settings,
  now: number,
): Decision | undefined {
  const { key } = settings;
  const { state } = twins;
  const commands = activeCommands(twins);
  const own = commands.find((c) => c.deploymentKey === key);
  const other = commands.find((c) => c.deploymentKey !== key);

  let decision: Decision | undefined;
  if (state?.state && inFlight(twins, poll, settings, now)) {
    decision = {
      action: "schedule",
      outcome: "in_progress",
      reason: `in progress: ${state.version} (${state.state})`,
      version: state.version,
      state: state.state,
      since: state.updatedAt,
    };
  }
  // The command of this deployment is running, even if the deployment state
  // is not known (e.g. c8y-deploy-status is not installed)
  if (!decision && own) {
    decision = {
      action: "schedule",
      outcome: "in_progress",
      reason: `in progress: ${own.version} (${own.operation} ${own.status})`,
      version: own.version,
      state: own.status,
      since: own.changedAt,
    };
  }
  if (!decision && other) {
    decision = {
      action: "schedule",
      outcome: "device_busy",
      reason: `device busy: ${other.operation} ${other.cmdId} (${other.status})`,
      state: other.status,
      operation: `${other.operation} ${other.cmdId}`,
      since: other.changedAt,
    };
  }
  if (!decision || decision.action !== "schedule") {
    return decision;
  }

  const since = Date.parse(decision.since ?? "");
  if (
    settings.inProgressTimeout > 0 &&
    !isNaN(since) &&
    now - since > settings.inProgressTimeout
  ) {
    return {
      ...decision,
      outcome: "stuck",
      reason: `no progress since ${decision.since}: ${decision.reason}`,
    };
  }
  return decision;
}

/**
 * Return the c8y_Deployment_<key> fragment to publish, or undefined if unchanged.
 * The installed version is never changed here (it is set by c8y-deploy-status
 * once an update has completed)
 */
export function membershipUpdate(
  current: DeploymentMembership | undefined,
  priority: number | undefined,
  key: string,
): DeploymentMembership | undefined {
  if (current && (priority === undefined || current.priority === priority)) {
    return undefined;
  }
  if (!current && priority === undefined) {
    return { deploymentKey: key };
  }
  return { ...(current ?? {}), deploymentKey: key, priority };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type EventOutcome =
  | ScheduleOutcome
  | "new_version"
  | "operation_requested"
  | "request_failed"
  | "gave_up"
  | "request_lost"
  | "reset"
  | "completed"
  | "failed";

export interface PollEvent {
  outcome: EventOutcome;
  text: string;
  fields: Record<string, unknown>;
}

// Outcomes which are always followed by another event, so they are only
// published with events = "all"
const DETAIL_OUTCOMES: EventOutcome[] = ["new_version"];

const REASONS: Record<string, string> = {
  "threshold.exceeded": "the rollout has not reached this device yet",
  "selectionCriteria.noMatch":
    "the device does not match the selection criteria of the deployment",
  "deployment.paused": "the deployment is paused",
  "deployment.stopped": "the deployment is stopped",
};

export function describeReason(reason: string | undefined): string {
  return (reason && REASONS[reason]) ?? reason ?? "unknown reason";
}

export function formatDuration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
    return `${ms / 3_600_000}h`;
  }
  if (ms >= 60_000 && ms % 60_000 === 0) {
    return `${ms / 60_000}m`;
  }
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

function errorHint(status: number | undefined): string {
  switch (status) {
    case 400:
      return "the request or the device context is invalid";
    case 403:
      return "the device is not allowed to access the deployment service";
    case 404:
      return "the deployment or target state does not exist";
    default:
      return "the request was rejected";
  }
}

function shortError(error: string | undefined): string {
  const text = (error ?? "").replace(/\s+/g, " ").trim();
  return text.length > 300 ? `${text.substring(0, 300)}...` : text;
}

export interface EventInfo {
  twins: Twins;
  attempts?: number;
  nextPollAt?: number; // ms
  now: number; // ms
}

/**
 * Describe the result of an evaluation, so that it can be explained to the
 * user (e.g. in the Cumulocity device events)
 */
export function describeEvent(
  decision: Decision,
  evaluation: Evaluation,
  phase: Phase,
  settings: Settings,
  info: EventInfo,
): PollEvent {
  const { key, targetState, maxAttempts } = settings;
  const deployment = `deployment ${key}`;
  const fields: Record<string, unknown> = {
    deploymentKey: key,
    targetState,
  };
  if (evaluation.priority !== undefined) {
    fields.priority = evaluation.priority;
  }
  if (!evaluation.ok) {
    fields.status = evaluation.status;
    fields.error = shortError(evaluation.error);
  }
  if (info.nextPollAt !== undefined) {
    fields.nextPollAt = new Date(info.nextPollAt).toISOString();
  }

  const event = (
    outcome: EventOutcome,
    text: string,
    extra = {},
  ): PollEvent => ({
    outcome,
    text,
    fields: { ...fields, outcome, ...extra },
  });

  switch (decision.action) {
    case "create":
      return event(
        "new_version",
        `Version ${decision.version} of ${deployment} is available`,
        { version: decision.version },
      );
    case "assigned":
      return event(
        "operation_requested",
        `Requested the operation to install version ${decision.version} of ${deployment} (attempt ${info.attempts ?? 1} of ${maxAttempts})`,
        { version: decision.version, attempts: info.attempts ?? 1 },
      );
    case "give-up":
      return event(
        "gave_up",
        `Version ${decision.version} of ${deployment} failed ${info.attempts ?? maxAttempts} times. It is not requested again until a new version is available`,
        { version: decision.version, attempts: info.attempts },
      );
    case "backoff": {
      const retry =
        info.nextPollAt !== undefined
          ? `, retrying in ${formatDuration(info.nextPollAt - info.now)}`
          : "";
      const status = evaluation.status ? ` (HTTP ${evaluation.status})` : "";
      return event(
        "request_failed",
        `Could not check ${deployment}${status}${retry}`,
      );
    }
    case "schedule":
    default:
      break;
  }

  const { version } = decision;
  switch (decision.outcome) {
    case "not_available": {
      const reason = describeReason(evaluation.reason);
      return event(
        "not_available",
        phase === "dry" || phase === "server"
          ? `No update available for ${deployment}: ${reason}`
          : `No operation requested for ${deployment}: ${reason}`,
        { reason: evaluation.reason },
      );
    }
    case "in_sync":
      return event(
        "in_sync",
        `The device is up to date with version ${version} of ${deployment}`,
        { version },
      );
    case "in_progress": {
      const { state } = decision;
      return event(
        "in_progress",
        `Version ${version} of ${deployment} is already being installed${state ? ` (${state})` : ""}`,
        { version, state, since: decision.since },
      );
    }
    case "device_busy":
      return event(
        "device_busy",
        `Another operation is in progress on the device (${decision.operation}: ${decision.state}). No operation is requested for ${deployment} until it is finished`,
        {
          operation: decision.operation,
          state: decision.state,
          since: decision.since,
        },
      );
    case "stuck": {
      const what = decision.operation
        ? `Operation ${decision.operation}`
        : `Version ${version} of ${deployment}`;
      return event(
        "stuck",
        `${what} has not progressed for more than ${formatDuration(settings.inProgressTimeout)} (${decision.state} since ${decision.since}). Please check the device`,
        {
          version,
          operation: decision.operation,
          state: decision.state,
          since: decision.since,
        },
      );
    }
    case "preview":
      return event(
        "preview",
        `Version ${version} of ${deployment} is available for target state ${targetState}. No operation is requested for preview target states`,
        { version },
      );
    case "not_created":
      return event(
        "not_created",
        `The server did not create an operation for version ${version} of ${deployment}`,
        { version },
      );
    case "service_unavailable":
      return event(
        "service_unavailable",
        `The deployment service (${SERVICE_NAME}) is not available on this tenant. Checking again every ${formatDuration(serviceCheckDelay(settings))}, or when the flow is restarted`,
      );
    case "deployment_not_found":
      return event(
        "deployment_not_found",
        `The ${deployment} does not exist on the tenant yet. Checking again every ${formatDuration(settings.interval)}`,
      );
    case "request_error":
    default:
      return event(
        "request_error",
        `Could not check ${deployment} (HTTP ${evaluation.status ?? "error"}): ${errorHint(evaluation.status)}`,
      );
  }
}

export function eventSignature(event: PollEvent): string {
  const { outcome, fields } = event;
  // Being in sync right after a successful installation is not news
  if (outcome === "completed") {
    return ["in_sync", fields.version ?? "", "", "", "", "", ""].join("|");
  }
  return [
    outcome,
    fields.version ?? "",
    fields.reason ?? "",
    fields.state ?? "",
    fields.operation ?? "",
    fields.status ?? "",
    fields.attempts ?? "",
  ].join("|");
}

// Results reported before the flow started are not reported again (they were
// either reported already, or happened before the flow was installed)
const RESULT_GRACE_MS = 60_000;

/**
 * Describe the result of a deployment (published by c8y-deploy-status), or
 * return undefined if it was already reported or is not a new result
 */
export function describeResult(
  state: DeploymentState | undefined,
  twins: Twins,
  poll: PollState,
  settings: Settings,
  startedAt: number,
): { event: PollEvent; signature: string } | undefined {
  if (!state || (state.state !== "SUCCESS" && state.state !== "FAILURE")) {
    return undefined;
  }
  const signature = `${state.version}|${state.state}|${state.updatedAt ?? ""}`;
  if (signature === poll.reportedResult) {
    return undefined;
  }
  const updatedAt = Date.parse(state.updatedAt ?? "");
  if (isNaN(updatedAt) || updatedAt < startedAt - RESULT_GRACE_MS) {
    return undefined;
  }

  const { key, targetState, maxAttempts } = settings;
  const version = state.version;
  const fields: Record<string, unknown> = {
    deploymentKey: key,
    targetState,
    version,
    state: state.state,
  };
  if (state.state === "SUCCESS") {
    return {
      signature,
      event: {
        outcome: "completed",
        text: `Version ${version} of deployment ${key} was installed successfully`,
        fields: { ...fields, outcome: "completed" },
      },
    };
  }

  const reason =
    typeof state.error === "string"
      ? state.error
      : twins.failure?.version === version
        ? twins.failure?.reason
        : undefined;
  const attempts = poll.version === version ? poll.attempts : undefined;
  let next = "";
  if (attempts !== undefined) {
    next =
      attempts < maxAttempts
        ? `. It is requested again at the next poll (attempt ${attempts + 1} of ${maxAttempts})`
        : `. No further attempts are made (${attempts} of ${maxAttempts})`;
  }
  return {
    signature,
    event: {
      outcome: "failed",
      text: `Installation of version ${version} of deployment ${key} failed${reason ? `: ${shortError(reason)}` : ""}${next}`,
      fields: {
        ...fields,
        outcome: "failed",
        reason: reason ? shortError(reason) : undefined,
        attempts,
      },
    },
  };
}

/**
 * Return the event message to publish, if any, and record its signature in the
 * poll state. With events = "changes", an event is only published if the
 * outcome differs from the previous one
 */
export function eventMessage(
  event: PollEvent,
  poll: PollState,
  settings: Settings,
  time: Date,
): Message | undefined {
  if (settings.events === "off") {
    return undefined;
  }
  if (settings.events === "changes") {
    if (DETAIL_OUTCOMES.includes(event.outcome)) {
      return undefined;
    }
    const signature = eventSignature(event);
    if (signature === poll.lastEvent) {
      return undefined;
    }
    poll.lastEvent = signature;
  } else {
    poll.lastEvent = eventSignature(event);
  }
  const fields = Object.fromEntries(
    Object.entries(event.fields).filter(([, v]) => v !== undefined),
  );
  return {
    time,
    topic: topics(settings).event,
    payload: JSON.stringify({
      text: event.text,
      time: time.toISOString(),
      ...fields,
    }),
    mqtt: { qos: 1 },
  };
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------

interface Cache {
  startedAt?: number;
  // The service check after the start of the flow was done
  startupChecked?: boolean;
  request?: RequestSpec;
  requestSeen?: boolean;
  poll?: PollState;
  twins: Twins;
  contextFile?: unknown;
  contextSeen?: boolean;
  detected?: Record<string, string>;
  counter: number;
}

// The flow context stores copies (JSON values), so the cache is loaded once per
// call and saved again when done
function loadCache(context: FlowContext): Cache {
  const cache = context.flow.get("cache");
  if (!cache || typeof cache !== "object") {
    return { twins: {}, counter: 0 };
  }
  return { ...cache, twins: cache.twins ?? {}, counter: cache.counter ?? 0 };
}

function saveCache(context: FlowContext, cache: Cache): void {
  context.flow.set("cache", cache);
}

function nowOf(time: Date | undefined): number {
  const t = time instanceof Date ? time.getTime() : Date.parse(`${time}`);
  return isNaN(t) ? Date.now() : t;
}

function parseJson(message: Message): any {
  const text = decodePayload(message.payload).trim();
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function retained(topic: string, payload: string, time: Date): Message {
  return { time, topic, payload, mqtt: { retain: true, qos: 1 } };
}

/**
 * Phase of a regular poll. In server mode the server decides whether to create
 * an operation, so a plain check is done while the device is busy
 */
function regularPhase(cache: Cache, settings: Settings, now: number): Phase {
  if (settings.mode !== "server") {
    return "dry";
  }
  return isBusy(cache.twins, cache.poll ?? {}, settings, now)
    ? "dry"
    : "server";
}

function newRequest(
  cache: Cache,
  settings: Settings,
  context: FlowContext,
  phase: Phase,
  due: number,
  now: number,
  expiring = phase === "create",
): RequestSpec {
  cache.counter += 1;
  return {
    due: Math.floor(due / 1000),
    expires: expiring ? Math.floor((now + CREATE_TTL_MS) / 1000) : 0,
    id: `${now.toString(36)}-${cache.counter}`,
    path: buildPath(settings, phase),
    body: buildBody(
      context.config?.context,
      cache.contextFile,
      context.config?.priority,
      enabledDetection(settings, cache.detected),
    ),
  };
}

function publishRequest(
  cache: Cache,
  spec: RequestSpec,
  settings: Settings,
  time: Date,
): Message {
  cache.request = spec;
  cache.requestSeen = true;
  if (settings.debug) {
    console.log("Scheduled request", {
      due: new Date(spec.due * 1000).toISOString(),
      path: spec.path,
      body: spec.body,
    });
  }
  return retained(topics(settings).request, formatRequest(spec), time);
}

function publishPollState(
  cache: Cache,
  poll: PollState,
  settings: Settings,
  time: Date,
): Message {
  cache.poll = poll;
  return retained(topics(settings).state, JSON.stringify(poll), time);
}

/**
 * Make sure a request is scheduled, and that it matches the current config
 * (e.g. after the params or the context file changed)
 */
function reconcile(
  cache: Cache,
  context: FlowContext,
  settings: Settings,
  time: Date,
): Message[] {
  const now = nowOf(time);
  cache.startedAt ??= now;
  cache.twins.trackedSince ??= new Date(cache.startedAt).toISOString();
  const elapsed = now - cache.startedAt;

  // Wait for the retained messages and the context file
  if (elapsed < STARTUP_GRACE_MS) {
    return [];
  }
  const waiting =
    (settings.waitForContext && !cache.contextSeen) ||
    (settings.detect.length > 0 && cache.detected === undefined);
  if (waiting && elapsed < CONTEXT_WAIT_MS) {
    return [];
  }

  const { request, poll = {} } = cache;
  if (!request) {
    const phase = regularPhase(cache, settings, now);
    const due = startupDue(now, settings);
    return [
      publishRequest(
        cache,
        newRequest(cache, settings, context, phase, due, now),
        settings,
        time,
      ),
    ];
  }

  // The request was executed, but its result never arrived (e.g. the flow was
  // restarted). Schedule a new dry run, as it is unknown if an operation was created.
  // After a restart, poll.sh first gets a chance to execute an overdue request
  const answered = poll.lastRequestId === request.id;
  const expected = Math.max(request.due * 1000, cache.startedAt);
  if (!answered && now > expected + RESPONSE_TIMEOUT_MS) {
    const phase = regularPhase(cache, settings, now);
    const next = newRequest(cache, settings, context, phase, now, now);
    const messages: Message[] = [];
    const updated: PollState = { ...poll };
    const event = eventMessage(
      {
        outcome: "request_lost",
        text: `No result was received for the last request of deployment ${settings.key}. Checking again`,
        fields: {
          deploymentKey: settings.key,
          targetState: settings.targetState,
          outcome: "request_lost",
        },
      },
      updated,
      settings,
      time,
    );
    if (event) {
      messages.push(event, publishPollState(cache, updated, settings, time));
    }
    messages.push(publishRequest(cache, next, settings, time));
    return messages;
  }

  // The deployment service was not found before the flow (re)started: check
  // again now instead of waiting for service_check_interval, e.g. after the
  // service was subscribed and the mapper restarted
  if (!cache.startupChecked) {
    cache.startupChecked = true;
    const pending = !answered && now < request.due * 1000;
    const due = startupDue(now, settings);
    if (
      poll.service === "unavailable" &&
      (answered || pending) &&
      phaseOf(request.path, settings) !== "create" &&
      request.due * 1000 > due
    ) {
      if (settings.debug) {
        console.log("Checking the deployment service after startup");
      }
      const phase = regularPhase(cache, settings, now);
      return [
        publishRequest(
          cache,
          newRequest(cache, settings, context, phase, due, now),
          settings,
          time,
        ),
      ];
    }
  }

  // Update a pending request if the config or the busy state changed. Only
  // before it is due, as poll.sh might already be executing it
  if (!answered && now < request.due * 1000) {
    const current = phaseOf(request.path, settings);
    const phase =
      current === "create" ? current : regularPhase(cache, settings, now);
    const expected = newRequest(
      cache,
      settings,
      context,
      phase,
      request.due * 1000,
      now,
    );
    if (expected.path !== request.path || expected.body !== request.body) {
      expected.expires = request.expires;
      return [publishRequest(cache, expected, settings, time)];
    }
  }
  return [];
}

/**
 * Next check of a deployment service which was not found: not more often than
 * the poll interval, at the fixed offset of the device within it
 */
export function serviceCheckDue(now: number, settings: Settings): number {
  return nextSlot(
    now + serviceCheckDelay(settings) - settings.interval,
    settings,
  );
}

export function serviceCheckDelay(settings: Settings): number {
  return Math.max(settings.serviceCheckInterval, settings.interval);
}

/**
 * Log when the deployment service or the deployment appears or disappears, but
 * not on every poll
 */
function logServiceChange(
  previous: PollState,
  service: "available" | "unavailable",
  evaluation: Evaluation,
  settings: Settings,
): void {
  if (service === "unavailable") {
    if (previous.service !== "unavailable") {
      console.warn(
        `The deployment service (${SERVICE_NAME}) is not available on this tenant. Checking again every ${formatDuration(serviceCheckDelay(settings))}`,
      );
    }
    return;
  }
  if (previous.service === "unavailable") {
    console.log(`The deployment service (${SERVICE_NAME}) is available`);
  }
  const found = evaluation.ok;
  if (
    !found &&
    (previous.deploymentFound !== false || previous.service !== "available")
  ) {
    console.log(
      `Deployment ${settings.key} does not exist yet. Checking again every ${formatDuration(settings.interval)}`,
    );
  } else if (found && previous.deploymentFound === false) {
    console.log(`Deployment ${settings.key} was found`);
  }
}

function handleResult(
  cache: Cache,
  evaluation: Evaluation,
  context: FlowContext,
  settings: Settings,
  time: Date,
): Message[] {
  const now = nowOf(time);
  const request = cache.request;
  if (!request || request.id !== evaluation.id) {
    if (settings.debug) {
      console.log("Ignoring result of an old request", { id: evaluation.id });
    }
    return [];
  }

  const t = topics(settings);
  const phase = phaseOf(request.path, settings);
  const poll: PollState = {
    ...(cache.poll ?? {}),
    lastRequestId: request.id,
  };
  const messages: Message[] = [];

  const decision = decide(evaluation, phase, cache.twins, poll, settings, now);
  if (settings.debug) {
    console.log("Deployment evaluation", { phase, evaluation, decision });
  }
  if (decision.action === "create" && isOrphaned(cache.twins, settings, now)) {
    console.warn(
      "Ignoring the deployment state, as the command of the deployment is no longer running",
      { state: cache.twins.state },
    );
  }

  // A missing service or deployment is an answer too, so it does not count as
  // a failed request (which would be retried sooner)
  const service = serviceStatus(evaluation);
  if (service !== undefined) {
    logServiceChange(cache.poll ?? {}, service, evaluation, settings);
    poll.service = service;
    poll.deploymentFound = evaluation.ok;
    poll.lastPollAt = time.toISOString();
    poll.failures = 0;
  }
  if (evaluation.ok) {
    if (evaluation.priority !== undefined) {
      poll.priority = evaluation.priority;
    }
    const membership = membershipUpdate(
      cache.twins.membership,
      evaluation.priority,
      settings.key,
    );
    if (membership) {
      cache.twins.membership = membership;
      messages.push(retained(t.membership, JSON.stringify(membership), time));
    }
  }

  let next: RequestSpec;
  const regular = regularPhase(cache, settings, now);
  switch (decision.action) {
    case "create":
      // In server mode (after a check while the device was busy), the server decides
      next = newRequest(
        cache,
        settings,
        context,
        settings.mode === "server" ? "server" : "create",
        now,
        now,
        true,
      );
      break;

    case "assigned": {
      const attempts =
        poll.version === decision.version ? (poll.attempts ?? 0) + 1 : 1;
      poll.version = decision.version;
      poll.attempts = attempts;
      poll.requestedAt = time.toISOString();
      // A version which is already assigned leaves the deployment state
      // unchanged, e.g. when an update is retried after a failure. The
      // operation is delivered while the request is running, so its command
      // (and the states reported by c8y-deploy-status) can be seen first
      if (
        cache.twins.state?.version !== decision.version &&
        !commandSince(cache.twins, decision.version, request.due * 1000)
      ) {
        const state: DeploymentState = {
          deploymentKey: settings.key,
          version: decision.version,
          assignedAt: time.toISOString(),
          state: "ASSIGNED",
          updatedAt: time.toISOString(),
        };
        cache.twins.state = state;
        messages.push(retained(t.deploymentState, JSON.stringify(state), time));
      }
      next = newRequest(
        cache,
        settings,
        context,
        regular,
        nextSlot(now, settings),
        now,
      );
      break;
    }

    case "backoff": {
      poll.failures = (cache.poll?.failures ?? 0) + 1;
      console.warn("Deployment evaluation failed, retrying", {
        reason: decision.reason,
        failures: poll.failures,
      });
      // Never repeat an operation request, as the operation might have been created
      next = newRequest(
        cache,
        settings,
        context,
        regular,
        now + backoffDelay(poll.failures, settings),
        now,
      );
      break;
    }

    case "give-up":
      console.warn("Not requesting the deployment again", {
        reason: decision.reason,
      });
      next = newRequest(
        cache,
        settings,
        context,
        regular,
        nextSlot(now, settings),
        now,
      );
      break;

    case "schedule":
    default:
      if (!evaluation.ok && service === undefined) {
        console.error("Deployment evaluation failed", {
          reason: decision.reason,
        });
      }
      next = newRequest(
        cache,
        settings,
        context,
        regular,
        service === "unavailable"
          ? serviceCheckDue(now, settings)
          : nextSlot(now, settings),
        now,
      );
      break;
  }

  const event = eventMessage(
    describeEvent(decision, evaluation, phase, settings, {
      twins: cache.twins,
      attempts: poll.attempts,
      nextPollAt: next.due * 1000,
      now,
    }),
    poll,
    settings,
    time,
  );
  if (event) {
    messages.push(event);
  }

  messages.push(publishPollState(cache, poll, settings, time));
  messages.push(publishRequest(cache, next, settings, time));
  return messages;
}

/**
 * Reset the failed attempts (e.g. after the cause of a failed installation was
 * fixed), so that the offered version is requested again, and check again now
 */
function handleReset(
  cache: Cache,
  message: Message,
  context: FlowContext,
  settings: Settings,
  time: Date,
): Message[] {
  // An empty payload clears a retained reset (see below)
  if (decodePayload(message.payload).trim() === "") {
    return [];
  }
  const t = topics(settings);
  const now = nowOf(time);
  // Clear the reset in case it was published as retained, as it would otherwise
  // be applied again after each restart
  const messages: Message[] = [retained(t.reset, "", time)];
  const poll: PollState = { ...(cache.poll ?? {}), attempts: 0, failures: 0 };

  // A request which is due might already be executed by poll.sh, and its result
  // is evaluated with the reset attempts. Before the first request is known, one
  // is scheduled once the retained messages were received
  const { request } = cache;
  const answered = request !== undefined && poll.lastRequestId === request.id;
  let next: RequestSpec | undefined;
  if (request && (answered || now < request.due * 1000)) {
    const phase = phaseOf(request.path, settings);
    next =
      phase === "create" && !answered
        ? undefined
        : newRequest(
            cache,
            settings,
            context,
            regularPhase(cache, settings, now),
            now,
            now,
          );
  }
  console.log("Reset the attempts", {
    version: poll.version,
    nextPollAt: next ? new Date(next.due * 1000).toISOString() : undefined,
  });

  const event = eventMessage(
    {
      outcome: "reset",
      text: `The attempts of deployment ${settings.key} were reset${poll.version ? ` (version ${poll.version})` : ""}. Checking again`,
      fields: {
        deploymentKey: settings.key,
        targetState: settings.targetState,
        outcome: "reset",
        version: poll.version,
        nextPollAt: next ? new Date(next.due * 1000).toISOString() : undefined,
      },
    },
    poll,
    settings,
    time,
  );
  if (event) {
    messages.push(event);
  }
  messages.push(publishPollState(cache, poll, settings, time));
  if (next) {
    messages.push(publishRequest(cache, next, settings, time));
  }
  return messages;
}

export function onStartup(time: Date, context: FlowContext): Message[] {
  const cache = loadCache(context);
  cache.startedAt = nowOf(time);
  cache.twins.trackedSince = new Date(cache.startedAt).toISOString();
  saveCache(context, cache);
  return [];
}

export function onInterval(time: Date, context: FlowContext): Message[] {
  const settings = getSettings(context.config);
  if (!isValidKey(settings.key)) {
    return [];
  }
  const cache = loadCache(context);
  const messages = reconcile(cache, context, settings, time);
  saveCache(context, cache);
  return messages;
}

export function onMessage(message: Message, context: FlowContext): Message[] {
  const settings = getSettings(context.config);
  if (!isValidKey(settings.key)) {
    console.error("Invalid deployment_key", { key: settings.key });
    return [];
  }
  const cache = loadCache(context);
  const time = message.time instanceof Date ? message.time : new Date();
  const messages = processMessage(cache, message, context, settings, time);
  saveCache(context, cache);
  return messages;
}

/**
 * Report the result of a deployment once it is finished
 */
function reportResult(cache: Cache, settings: Settings, time: Date): Message[] {
  if (settings.events === "off") {
    return [];
  }
  cache.startedAt ??= nowOf(time);
  const poll: PollState = { ...(cache.poll ?? {}) };
  const result = describeResult(
    cache.twins.state,
    cache.twins,
    poll,
    settings,
    cache.startedAt,
  );
  if (!result) {
    return [];
  }
  poll.reportedResult = result.signature;
  const messages: Message[] = [];
  const event = eventMessage(result.event, poll, settings, time);
  if (event) {
    messages.push(event);
  }
  messages.push(publishPollState(cache, poll, settings, time));
  return messages;
}

function processMessage(
  cache: Cache,
  message: Message,
  context: FlowContext,
  settings: Settings,
  time: Date,
): Message[] {
  const t = topics(settings);
  switch (message.topic) {
    case t.request:
      cache.request = parseRequest(decodePayload(message.payload));
      cache.requestSeen = true;
      return reconcile(cache, context, settings, time);
    case t.state:
      cache.poll = parseJson(message) ?? {};
      return [];
    case t.reset:
      return handleReset(cache, message, context, settings, time);
    case t.membership:
      cache.twins.membership = parseJson(message);
      return [];
    case t.deploymentState: {
      cache.twins.state = parseJson(message);
      const messages = reportResult(cache, settings, time);
      if (settings.mode === "server") {
        messages.push(...reconcile(cache, context, settings, time));
      }
      return messages;
    }
    case t.context: {
      const text = decodePayload(message.payload).trim();
      const previous = JSON.stringify(cache.contextFile ?? null);
      cache.contextFile = text === "" ? undefined : text;
      cache.contextSeen = true;
      if (previous !== JSON.stringify(cache.contextFile ?? null)) {
        return reconcile(cache, context, settings, time);
      }
      return [];
    }
    case t.detect: {
      const previous = JSON.stringify(cache.detected ?? null);
      cache.detected = detectedContext(decodePayload(message.payload));
      if (previous !== JSON.stringify(cache.detected)) {
        return reconcile(cache, context, settings, time);
      }
      return [];
    }
    case t.response: {
      const evaluation = parseEvaluation(decodePayload(message.payload));
      if (!evaluation) {
        console.warn("Ignoring invalid poll result");
        return [];
      }
      return handleResult(cache, evaluation, context, settings, time);
    }
    default:
      if (
        trackCommand(
          cache.twins,
          message.topic,
          decodePayload(message.payload),
          settings,
          time,
        ) &&
        settings.mode === "server"
      ) {
        return reconcile(cache, context, settings, time);
      }
      return [];
  }
}
