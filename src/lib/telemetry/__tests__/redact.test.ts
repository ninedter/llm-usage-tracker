import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DROP_FIELDS, ENV_ALLOWLIST, maskSecrets, toPreview } from "../redact";

const hookPath = fileURLToPath(new URL("../../../../hooks/agent-monitor-hook.py", import.meta.url));
const messagingToken = "sentinel-violet-messaging";
const fake = "sk-ant-" + "X".repeat(48);
const contentPrefix = "a".repeat(1993) + " ";
const longSecret = contentPrefix + fake;
const description = "d".repeat(197) + " " + fake;

type HookEvent = {
  type: string;
  payload: Record<string, unknown>;
};

type HookRun = {
  bodies: {
    event_type: string;
    summary: string;
    content: string;
    files_affected: string[];
    agent_cwd: string;
    agent_project: string;
  }[];
  masks: [string, string][];
  patternLoads: number;
  transportCalls: number;
  externalCalls: string[];
};

function runHook(events: HookEvent[], masks: string[] = [], patternError?: "missing" | "unreadable"): HookRun {
  const script = String.raw`
import builtins
import io
import json
import os
import runpy
import sys

request = json.load(sys.stdin)
pattern_loads = 0
transport_calls = []
external_calls = []

def audit(event, args):
    global pattern_loads
    if event == "open" and str(args[0]).endswith("/secret-patterns.json"):
        pattern_loads += 1
    if event.startswith("socket.") or event in (
        "subprocess.Popen", "os.system", "os.posix_spawn", "os.fork", "os.exec"
    ):
        external_calls.append(event)
        raise AssertionError(event)

sys.addaudithook(audit)
if request.get("patternError"):
    original_open = builtins.open
    def open_patterns(path, *args, **kwargs):
        if str(path).endswith("/secret-patterns.json"):
            error = FileNotFoundError if request["patternError"] == "missing" else PermissionError
            raise error(path)
        return original_open(path, *args, **kwargs)
    builtins.open = open_patterns

hook = runpy.run_path(sys.argv[1])
build_body = hook["build_body"]
build_body.__globals__["post_json"] = lambda *args, **kwargs: transport_calls.append(args)
bodies = []
for event in request["events"]:
    os.environ["CLAUDE_HOOK_TYPE"] = event["type"]
    bodies.append(build_body(event["payload"]))
    if request.get("patternError"):
        os.environ["MONITOR_URL"] = "http://127.0.0.1:3789"
        sys.stdin = io.StringIO(json.dumps(event["payload"]))
        hook["main"]()

mask = hook["mask_secrets"]
print(json.dumps({
    "bodies": bodies,
    "masks": [[mask(value), mask(mask(value))] for value in request["masks"]],
    "patternLoads": pattern_loads,
    "transportCalls": len(transport_calls),
    "externalCalls": external_calls,
}))
`;
  return JSON.parse(execFileSync("python3", ["-S", "-c", script, hookPath], {
    cwd: tmpdir(),
    env: { ...process.env, CLAUDE_CODE_MESSAGING_TOKEN: messagingToken },
    input: JSON.stringify({ events, masks, patternError }),
    encoding: "utf8",
  }));
}

function toolEvent(type: string, value: unknown): HookEvent {
  return { type, payload: { tool_input: value, tool_result: value } };
}

describe("telemetry redaction", () => {
  it("masks before slicing the hook payload", () => {
    expect(toPreview("é" + fake)).toEqual({
      preview: "é[REDACTED]",
      bytes: Buffer.byteLength("é" + fake),
    });
    expect(toPreview(null)).toEqual({ preview: null, bytes: null });
    expect(toPreview("😀".repeat(2001)).preview).toBe("😀".repeat(2000));

    const events = [
      ["PostToolUse", "tool_result"],
      ["PreToolUse", "tool_call"],
      ["Stop", "stop"],
      ["SubagentStop", "subagent_stop"],
      ["SessionStart", "session_start"],
      ["SessionEnd", "session_end"],
      ["Notification", "notification"],
      ["UnknownEvent", "unknownevent"],
    ] as const;
    const { bodies } = runHook(events.map(([type]) => ({
      type,
      payload: {
        prefix: "a".repeat(1979) + " " + fake,
        cwd: "/synthetic/" + fake,
        tool_input: {
          description: type === "SubagentStop" ? fake : description,
          file_path: "/synthetic/" + fake,
        },
        tool_result: longSecret,
        stop_reason: longSecret,
        message: longSecret,
      },
    })));

    for (const [index, body] of bodies.entries()) {
      expect(body.event_type).toBe(events[index][1]);
      expect(JSON.stringify(body)).not.toContain(fake);
      expect(JSON.stringify(body)).not.toContain(messagingToken);
      expect(body.files_affected).toEqual(["/synthetic/[REDACTED]"]);
      expect(body.agent_cwd).toBe("/synthetic/[REDACTED]");
      if (["PreToolUse", "PostToolUse", "SubagentStop", "SessionStart", "SessionEnd"].includes(events[index][0])) {
        expect(body.summary).toContain("[R");
      }
      expect(body.summary.length).toBeLessThanOrEqual(200);
      expect(body.content.length).toBeLessThanOrEqual(2000);
      if (body.content) expect(body.content).toContain("[R");
    }
    expect(bodies[0].content).toBe((contentPrefix + "[REDACTED]").slice(0, 2000));
    expect(bodies[0].summary).toHaveLength(200);

    const { bodies: [agent, notification, unicode] } = runHook([
      { type: "PreToolUse", payload: {
        tool_name: "Agent",
        tool_input: { description: fake, subagent_type: fake },
      } },
      { type: "Notification", payload: { message: { text: "compaction " + fake } } },
      toolEvent("PostToolUse", "😀".repeat(2001)),
    ]);
    expect(agent.event_type).toBe("subagent_start");
    expect(agent.summary).toBe("Subagent ([REDACTED]): [REDACTED]");
    expect(notification.event_type).toBe("compaction");
    expect(notification.content).toContain("compaction [REDACTED]");
    expect(unicode.content).toBe("😀".repeat(2000));
  });

  it("uses the same idempotent patterns for each credential family", () => {
    const cases = [
      ["sk-" + "A".repeat(48), "sk-short"],
      [fake, "sk-ant-short"],
      ["xai-" + "X".repeat(48), "xai-notes"],
      ["AIza" + "B".repeat(35), "AIza-sample"],
      ...Array.from("pousr", (kind) => [`gh${kind}_` + "C".repeat(36), `gh${kind}_docs`]),
      ...Array.from("abpr", (kind) => [`xox${kind}-12345-67890-ABCDEFGHIJKL`, `xox${kind}-guide`]),
      ["AKIA" + "D".repeat(16), "AKIA" + "D".repeat(17)],
      ["Authorization :  Bearer   alpha.beta.gamma", "Authorization policy"],
      ["authorization: Basic  bm90OnJlYWw=", "Basic training"],
      ['"Authorization": "Bearer alpha.beta.gamma"', '"Authorization": "required"'],
      ["Cookie: one=value; two=other; three=last", "Cookie preferences"],
      ["Set-Cookie : one=value; Path=/; HttpOnly", "Set-Cookie policy"],
      ['"Cookie": "one=value; two=other"', '"Cookie" settings'],
      ["sessionKey=synthetic", "sessionKey is optional"],
      ["-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----", "-----BEGIN PUBLIC KEY-----"],
      [String.raw`-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC\n-----END RSA PRIVATE KEY-----`, "RSA PRIVATE KEY notes"],
      ["-----BEGIN OPENSSH PRIVATE KEY-----\n" + "X".repeat(2000), "-----BEGIN CERTIFICATE-----"],
      ["-----BEGIN EC PRIVATE KEY-----\nSYNTHETIC\n", "-----END EC PRIVATE KEY-----"],
      ['"password": "a synthetic \\"quoted\\" phrase"', '"password" is a label'],
      ["passwd='synthetic phrase'", "passwds=public"],
      ["secret=synthetic", "secretary=public"],
      ['token="synthetic phrase"', "token count=42"],
      ["DB_PASSWORD=orchid-42", "max_tokens: 4096"],
      ["NPM_TOKEN=orchid-42", "input_tokens"],
      ['"access_token": "synthetic.jwt.value"', "token_count=42"],
      ['"client_secret": "orchid-42"', "task-3-review-dispatch"],
      ["accessToken: synthetic.jwt.value", "flask-microservice-template"],
      ["PGPASSWORD=orchid-42", "passwords=public"],
      ["NPM_AUTH_TOKEN=orchid-42", "display_token_count=42"],
      ['"oauth__accessToken": "synthetic.jwt.value"', "word-".repeat(8000)],
      ["db-password=orchid-42", "db-password-policy=public"],
      ['"refresh_token": "synthetic.jwt.value"', "wordghp_" + "C".repeat(36)],
      ['"id_token": "synthetic.jwt.value"', "wordxoxb-12345-67890-ABCDEFGHIJKL"],
    ].flatMap(([credential, benign]) => [
      { value: credential, expected: "[REDACTED]" },
      { value: benign, expected: benign },
    ]);
    const { masks } = runHook([], cases.map(({ value }) => value));
    for (const [index, { value, expected }] of cases.entries()) {
      const masked = maskSecrets(value);
      expect(masked, value).toBe(expected);
      expect(maskSecrets(masked), value).toBe(expected);
      expect(masks[index], value).toEqual([expected, expected]);
    }
    expect(maskSecrets("before\nCookie: a=b; c=d\nafter")).toBe("before\n[REDACTED]\nafter");
    const capped = ("a".repeat(1940) + "-----BEGIN EC PRIVATE KEY-----\n" + "X".repeat(100)).slice(0, 2000);
    expect(maskSecrets(capped)).toBe("a".repeat(1940) + "[REDACTED]");
    expect(runHook([], [capped]).masks).toEqual([[maskSecrets(capped), maskSecrets(capped)]]);
  });

  it("masks space-separated long credential flags in TypeScript and the Python hook", () => {
    const cases = [
      ...["password", "db-password", "passwd", "client-secret", "npm-token", "api-token",
        "api-key", "apikey", "api_key", "access-key", "access_key", "private-key"].map(flag =>
        ["--" + flag + " abc", "--" + flag + " [REDACTED]"]),
      ['cmd --api-token "a b" tail', "cmd --api-token [REDACTED] tail"],
      ["--password\t'hunter2 abc' --npm-token abc", "--password\t[REDACTED] --npm-token [REDACTED]"],
      ["--token-file ./path --password-stdin --secret-name foo -p abc", "--token-file ./path --password-stdin --secret-name foo -p abc"],
      ["--api-token=abc", "[REDACTED]"],
      ["--password Authorization: Bearer abc", "--password [REDACTED]"],
    ];
    const inputs = cases.map(([input]) => input);
    const expected = cases.map(([, masked]) => masked);
    expect.soft(inputs.map(maskSecrets)).toEqual(expected);
    expect(runHook([], inputs).masks).toEqual(expected.map(masked => [masked, masked]));
    expect(expected.map(maskSecrets)).toEqual(expected);
  });

  it("masks widened credential names, URL userinfo, any auth scheme and JWTs in TypeScript and the Python hook", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
    const cases = [
      ["AWS_SECRET_ACCESS_KEY=orchid-42", "[REDACTED]"],
      ["aws_secret_access_key = orchid-42", "[REDACTED]"],
      ["AWS_ACCESS_KEY_ID=orchid-42", "[REDACTED]"],
      ["API_KEY=orchid-42", "[REDACTED]"],
      ['{"api_key": "orchid-42"}', "{[REDACTED]}"],
      ['{"apiKey":"orchid-42"}', "{[REDACTED]}"],
      ["awsApiKey=orchid-42", "[REDACTED]"],
      ["s3AccessKeyId: orchid-42", "[REDACTED]"],
      ["x-api-key: orchid-42", "[REDACTED]"],
      ['"private_key_id": "orchid-42"', "[REDACTED]"],
      ["auth-key=orchid-42", "[REDACTED]"],
      ["postgres://user:orchid-42@host/db", "postgres://user:[REDACTED]@host/db"],
      ["https://user:orchid-42@host/repo.git", "https://user:[REDACTED]@host/repo.git"],
      ["REDIS_URL=redis://:orchid-42@host:6379", "REDIS_URL=redis://:[REDACTED]@host:6379"],
      ["Authorization: token orchid-42", "[REDACTED]"],
      ["Proxy-Authorization: Bearer orchid-42", "[REDACTED]"],
      ['"proxy-authorization": "Digest orchid 42"', "[REDACTED]"],
      [jwt, "[REDACTED]"],
      ["got " + jwt + " back", "got [REDACTED] back"],
      // Benign lookalikes stay as they are.
      ["keyboard=1", "keyboard=1"],
      ["monkey: x", "monkey: x"],
      ["key=value", "key=value"],
      ["public_key=orchid-42", "public_key=orchid-42"],
      ["api_keys_count=3", "api_keys_count=3"],
      ["privateKeyPath=/synthetic/id.pem", "privateKeyPath=/synthetic/id.pem"],
      ["https://host/path@v2", "https://host/path@v2"],
      ["https://host:8080/path@v2", "https://host:8080/path@v2"],
      ["ssh://git@host/repo.git", "ssh://git@host/repo.git"],
      ["git@github.com:org/repo.git", "git@github.com:org/repo.git"],
      ["Authorization required", "Authorization required"],
      ['"Authorization": "required"', '"Authorization": "required"'],
      ["eyJhbGciOi.e30.c2ln", "eyJhbGciOi.e30.c2ln"],
      ["eyJdocs.md", "eyJdocs.md"],
    ];
    const inputs = cases.map(([input]) => input);
    const expected = cases.map(([, masked]) => masked);
    expect.soft(inputs.map(maskSecrets)).toEqual(expected);
    expect(expected.map(maskSecrets)).toEqual(expected);
    expect(runHook([], inputs).masks).toEqual(expected.map(masked => [masked, masked]));
  });

  it("masks scalars stored under credential keys", () => {
    const raw = { api_key: 12345678, apiKey: true, enabled_token: false, max_tokens: 4096, keyboard: 1, password: null };
    expect(JSON.parse(toPreview(raw).preview!)).toEqual({
      api_key: "[REDACTED]", apiKey: "[REDACTED]", enabled_token: "[REDACTED]",
      max_tokens: 4096, keyboard: 1, password: null,
    });
  });

  it("applies structured redaction to bounded JSON carried as text", () => {
    const doc = {
      instructions: "omit",
      env: { PRIVATE_TAG: "orchid-42", HC_TERMINAL_ID: "t7" },
      api_key: "orchid-42",
      note: "ok",
    };
    const expected = { env: { HC_TERMINAL_ID: "t7" }, api_key: "[REDACTED]", note: "ok" };
    const top = toPreview("  " + JSON.stringify(doc, null, 2) + "\n");
    expect(top.preview).toBe(JSON.stringify(expected));
    expect(top.bytes).toBe(Buffer.byteLength("  " + JSON.stringify(doc, null, 2) + "\n"));

    const nested = { result: JSON.stringify([{ session_context: "omit", n: 1 }]), inner: JSON.stringify({ text: JSON.stringify(doc) }) };
    expect(JSON.parse(toPreview(nested).preview!)).toEqual({
      result: '[{"n":1}]',
      inner: JSON.stringify({ text: JSON.stringify(expected) }),
    });

    // JSON text under an env key keeps only allowlisted variables.
    expect(JSON.parse(toPreview({
      environment: '{"PATH":"/bin","AWS_SECRET_ACCESS_KEY":"x","HC_TERMINAL_ID":"t1"}',
    }).preview!)).toEqual({ environment: '{"HC_TERMINAL_ID":"t1"}' });

    // Text path: not JSON, JSON scalars, and documents over 65,536 characters.
    expect(toPreview("{not json password=orchid-42}").preview).toBe("{not json [REDACTED]}");
    expect(toPreview('"instructions"').preview).toBe('"instructions"');
    const big = '{"instructions":"kept-as-text","password":"orchid-42","pad":"' + "x".repeat(65_536) + '"}';
    const bigPreview = toPreview(big).preview!;
    expect(bigPreview.startsWith('{"instructions":"kept-as-text",[REDACTED],"pad":"x')).toBe(true);
    const head = '{"instructions":"omit","pad":"';
    const atLimit = head + "x".repeat(65_536 - head.length - 2) + '"}';
    expect(atLimit).toHaveLength(65_536);
    expect(toPreview(atLimit).preview).toMatch(/^\{"pad":"x+$/);
  });

  it("filters nested tool maps while retaining original byte counts", () => {
    expect(DROP_FIELDS).toEqual(["session-owner", "session_context", "instructions", "wireToolInputs"]);
    expect(ENV_ALLOWLIST).toEqual([
      "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "HC_TERMINAL_ID", "CLAUDE_CODE_ENTRYPOINT",
    ]);
    const allAllowed = {
      CLAUDE_CODE_SESSION_ID: "synthetic-session",
      CLAUDE_PID: "42",
      HC_TERMINAL_ID: "t7",
      CLAUDE_CODE_ENTRYPOINT: "cli",
    };
    const examples = ["env", "environment", "envVars"].flatMap((key) => {
      const nested = (env: Record<string, unknown>) => ({ items: [{ [key]: env }], PRIVATE_TAG: "public" });
      return [
        { raw: nested({ HC_TERMINAL_ID: "t7", PRIVATE_TAG: "orchid-42" }),
          expected: nested({ HC_TERMINAL_ID: "t7" }) },
        { raw: nested({ PRIVATE_TAG: "orchid-42" }), expected: nested({}) },
        { raw: nested({ ...allAllowed, PRIVATE_TAG: "orchid-42", CLAUDE_CODE_MESSAGING_TOKEN: messagingToken }),
          expected: nested(allAllowed) },
        { raw: nested({ HC_TERMINAL_ID: { envVars: { CLAUDE_PID: "42", PRIVATE_TAG: "orchid-42" } } }),
          expected: nested({ HC_TERMINAL_ID: { envVars: { CLAUDE_PID: "42" } } }) },
      ];
    });
    const { bodies } = runHook(examples.flatMap(({ raw }) => [
      toolEvent("PreToolUse", raw),
      toolEvent("PostToolUse", raw),
    ]));
    for (const [index, { raw, expected }] of examples.entries()) {
      const preview = toPreview(raw);
      expect(JSON.parse(preview.preview!)).toEqual(expected);
      expect(preview.bytes).toBe(Buffer.byteLength(JSON.stringify(raw)));
      for (const body of bodies.slice(index * 2, index * 2 + 2)) {
        expect(JSON.parse(body.content)).toEqual(expected);
        expect(JSON.stringify(body)).not.toContain("orchid-42");
        expect(JSON.stringify(body)).not.toContain(messagingToken);
      }
    }
  });

  it("omits dropped fields at any depth and masks structured string values", () => {
    const raw = {
      "session-owner": "omit",
      items: [{ session_context: "omit", instructions: "omit", wireToolInputs: "omit", file: fake }],
      headers: { Authorization: "Basic bm90OnJlYWw=", Cookie: "a=b; c=d" },
      password: "synthetic phrase",
    };
    const expected = {
      items: [{ file: "[REDACTED]" }],
      headers: { Authorization: "[REDACTED]", Cookie: "[REDACTED]" },
      password: "[REDACTED]",
    };
    const preview = toPreview(raw);
    expect(JSON.parse(preview.preview!)).toEqual(expected);
    expect(preview.bytes).toBe(Buffer.byteLength(JSON.stringify(raw)));
    const { bodies } = runHook(["PreToolUse", "PostToolUse", "UnknownEvent"].map((type) => toolEvent(type, raw)));
    for (const body of bodies) expect(JSON.stringify(body)).not.toContain("omit");
    expect(bodies.slice(0, 2).map(({ content }) => JSON.parse(content))).toEqual([expected, expected]);
    expect(JSON.parse(bodies[2].content)).toEqual({ tool_input: expected, tool_result: expected });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const unavailable of [undefined, Symbol(), BigInt(1), circular]) {
      expect(toPreview(unavailable)).toEqual({ preview: null, bytes: null });
    }
    expect(toPreview({ toJSON: () => ({ text: fake }) })).toEqual({
      preview: '{"text":"[REDACTED]"}',
      bytes: Buffer.byteLength(JSON.stringify({ text: fake })),
    });
  });

  it("masks structured credential assignments and preserves ordinary project paths", () => {
    const raw = {
      DB_PASSWORD: "orchid-42",
      NPM_TOKEN: "orchid-42",
      access_token: "synthetic.jwt.value",
      client_secret: "orchid-42",
      accessToken: "synthetic.jwt.value",
      PGPASSWORD: "orchid-42",
      max_tokens: 4096,
      input_tokens: 42,
      token_count: "42",
    };
    const expected = {
      DB_PASSWORD: "[REDACTED]",
      NPM_TOKEN: "[REDACTED]",
      access_token: "[REDACTED]",
      client_secret: "[REDACTED]",
      accessToken: "[REDACTED]",
      PGPASSWORD: "[REDACTED]",
      max_tokens: 4096,
      input_tokens: 42,
      token_count: "42",
    };
    const cwd = "/synthetic/flask-microservice-template";
    const file = cwd + "/task-3-review-dispatch.md";
    expect(JSON.parse(toPreview(raw).preview!)).toEqual(expected);
    const { bodies } = runHook(["PreToolUse", "PostToolUse"].map((type) => ({
      type,
      payload: { cwd, tool_input: { ...raw, file_path: file }, tool_result: raw },
    })));
    expect(JSON.parse(bodies[0].content)).toEqual({ ...expected, file_path: file });
    expect(JSON.parse(bodies[1].content)).toEqual(expected);
    for (const body of bodies) {
      expect(body.agent_cwd).toBe(cwd);
      expect(body.agent_project).toBe("flask-microservice-template");
      expect(body.files_affected).toEqual([file]);
    }
  });

  it("loads patterns once and builds large results without transport or subprocesses", () => {
    const text = "tool log line\n".repeat(18_000);
    const { bodies, patternLoads, transportCalls, externalCalls } = runHook([
      toolEvent("PostToolUse", { result: text }),
      toolEvent("PostToolUse", { result: fake + text }),
    ]);
    expect(bodies[0].content).toHaveLength(2000);
    expect(bodies[1].content).toContain("[REDACTED]");
    expect(bodies[1].content).not.toContain(fake);
    expect(patternLoads).toBe(1);
    expect(transportCalls).toBe(0);
    expect(externalCalls).toEqual([]);
  });

  it.each(["missing", "unreadable"] as const)("skips sending when patterns are %s", (error) => {
    const result = runHook([toolEvent("PostToolUse", fake)], [], error);
    expect(result.bodies).toEqual([null]);
    expect(result.transportCalls).toBe(0);
    expect(result.externalCalls).toEqual([]);
  });
});
