import { readFileSync } from "node:fs";
import { z } from "zod";

const nonempty = z.string().min(1);
const auth = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }).strict(),
  z
    .object({
      type: z.literal("basic"),
      username: nonempty,
      password: nonempty,
    })
    .strict(),
  z
    .object({
      type: z.literal("bearer"),
      token: z
        .string()
        .trim()
        .min(1)
        .regex(/^[!-~]+$/),
    })
    .strict(),
]);
const environment = z
  .object({
    name: nonempty,
    baseUrl: z.string().url(),
    auth: auth.default({ type: "none" }),
  })
  .strict();
export type Environment = z.infer<typeof environment>;

export function loadConfig(e = process.env): Environment {
  const name = e.AKHQ_ENV_NAME;
  let env: Environment;
  if (e.AKHQ_CONFIG_FILE) {
    const file = z
      .object({
        environments: z.array(environment).min(1),
        defaultEnvironment: nonempty.optional(),
      })
      .strict()
      .parse(JSON.parse(readFileSync(e.AKHQ_CONFIG_FILE, "utf8")));
    const names = new Set(file.environments.map((x) => x.name));
    if (
      names.size !== file.environments.length ||
      (file.defaultEnvironment && !names.has(file.defaultEnvironment))
    )
      throw Error("Invalid environment list");
    const selected = file.environments.find(
      (x) =>
        x.name ===
        (name ?? file.defaultEnvironment ?? file.environments[0].name),
    );
    if (!selected) throw Error("Unknown environment");
    env = selected;
  } else {
    const type = e.AKHQ_AUTH_TYPE ?? "none";
    if (
      (type !== "bearer" && e.AKHQ_AUTH_TOKEN) ||
      (type !== "basic" && (e.AKHQ_AUTH_PASSWORD || e.AKHQ_AUTH_USERNAME))
    )
      throw Error("Inconsistent credentials");
    env = environment.parse({
      name: name ?? "default",
      baseUrl: e.AKHQ_BASE_URL,
      auth:
        type === "basic"
          ? {
              type,
              username: e.AKHQ_AUTH_USERNAME,
              password: e.AKHQ_AUTH_PASSWORD,
            }
          : type === "bearer"
            ? { type, token: e.AKHQ_AUTH_TOKEN }
            : { type },
    });
  }
  const u = new URL(env.baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(
      u.protocol === "https:" ||
      (u.protocol === "http:" && (local || env.auth.type === "none"))
    )
  )
    throw Error("Invalid AKHQ URL");
  return { ...env, baseUrl: u.href.replace(/\/+$/, "") };
}
