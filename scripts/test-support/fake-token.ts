import { randomBytes } from "node:crypto";

// A long random fake token for tests the credential probe inspects. The probe
// fingerprints the token against every byte window of the launch environment,
// so a short or dictionary-word token can collide with ambient values such as a
// branch name. 32 random bytes as hex (64 characters) cannot.
export const fakeToken = (): string =>
  `fixture-${randomBytes(32).toString("hex")}`;
