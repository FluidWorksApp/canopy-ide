import { describe, expect, it } from "vitest";
import {
  remoteMatchesRepo,
  repoRefFromRemote,
} from "./gitLinks";

const repo = { host: "github.com", slug: "acme/agent" };

describe("repoRefFromRemote", () => {
  it("reads ssh, scp-style and https origins", () => {
    for (const url of [
      "git@github.com:acme/agent.git",
      "https://github.com/acme/agent",
      "https://user:tok@github.com/acme/agent.git/",
      "ssh://git@github.com:22/acme/agent.git",
      "git+ssh://git@github.com/acme/agent",
    ])
      expect(repoRefFromRemote(url), url).toEqual(repo);
    expect(repoRefFromRemote("https://ghe.corp.example:8443/g/sub/r.git")).toEqual({
      host: "ghe.corp.example:8443",
      slug: "g/sub/r",
    });
  });
  it("refuses what a card cannot name", () => {
    for (const url of ["", "/home/me/repo", "file:///home/me/repo", "C:\\repo", "https://github.com/solo", "https://github.com/a/../b"])
      expect(repoRefFromRemote(url), url).toBeNull();
  });
  it("matches the whole slug and the host", () => {
    expect(remoteMatchesRepo("git@github.com:ACME/Agent.git", repo)).toBe(true);
    expect(remoteMatchesRepo("git@gitlab.com:acme/agent.git", repo)).toBe(false);
    expect(remoteMatchesRepo("git@github.com:other/acme/agent.git", repo)).toBe(false);
    // An ssh config alias is not a hostname; the slug decides.
    expect(remoteMatchesRepo("work:acme/agent.git", repo)).toBe(true);
  });
});
