import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { downloadIssueImages, renderIssueImages } from "./issue-images.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const ID = "3f9a1c52-8d7e-4b0a-9c11-2e5d6a7b8c90";
const OTHER_ID = "0b2c4d6e-1111-4222-8333-944455566677";
const PRIVATE_HOST = "private-user-images.githubusercontent.com";
const signed = (id: string, ext = "png") =>
  `https://${PRIVATE_HOST}/12345/6789-${id}.${ext}?jwt=SECRET-SIGNATURE`;
const attachment = (id: string) =>
  `https://github.com/user-attachments/assets/${id}`;
const htmlOf = (...pairs: [string, string][]) =>
  pairs
    .map(
      ([id, src]) =>
        `<p><a href="${attachment(id)}"><img src="${src.replaceAll("&", "&amp;")}" alt="x"></a></p>`,
    )
    .join("\n");

async function inputs() {
  return join(await mkdtemp(join(tmpdir(), "issue-images-")), "inputs");
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}

// A fake fetch: each reply is chosen by the address, and every call is recorded.
function fakeFetch(
  reply: (url: string, call: Call) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return await reply(call.url, call);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const bytes = (contents: Buffer, status = 200) =>
  new Response(new Uint8Array(contents), { status });

test("a private repository's image is matched to its signed address and saved under a coordinator name", async () => {
  const directory = await inputs();
  const { fetch, calls } = fakeFetch(() => bytes(PNG));
  const result = await downloadIssueImages({
    body: `Intro\n\n![Home mock-up](${attachment(ID)})`,
    readHtml: async () => htmlOf([ID, signed(ID)]),
    directory,
    fetch,
  });
  assert.deepEqual(result?.failures, []);
  assert.equal(result?.images.length, 1);
  const [image] = result!.images;
  assert.equal(image!.path, join(directory, "image-1.png"));
  assert.equal(image!.alt, "Home mock-up");
  assert.equal(image!.place, "line 3 of the issue body");
  assert.deepEqual(await readFile(image!.path), PNG);
  assert.deepEqual(await readdir(directory), ["image-1.png"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, signed(ID));
  assert.equal(calls[0]!.init?.headers, undefined);
  assert.equal((await stat(image!.path)).mode & 0o222, 0);
});

test("an attachment id that starts with digits is matched to its own file name, not another's", async () => {
  const directory = await inputs();
  const first = `4${ID.slice(1)}`;
  const { fetch, calls } = fakeFetch((url) =>
    bytes(url.includes(first) ? PNG : JPEG),
  );
  const result = await downloadIssueImages({
    body: `![a](${attachment(OTHER_ID)})\n![b](${attachment(first)})`,
    readHtml: async () =>
      htmlOf([first, signed(first)], [OTHER_ID, signed(OTHER_ID, "jpg")]),
    directory,
    fetch,
  });
  assert.deepEqual(
    result?.images.map((image) => [image.alt, image.path.slice(-11)]),
    [
      ["a", "image-1.jpg"],
      ["b", "image-2.png"],
    ],
  );
  assert.deepEqual(
    calls.map((call) => call.url),
    [signed(OTHER_ID, "jpg"), signed(first)],
  );
});

test("an html img tag in the body is found with its alt text", async () => {
  const directory = await inputs();
  const { fetch } = fakeFetch(() => bytes(PNG));
  const result = await downloadIssueImages({
    body: `<img width="40" alt="Settings page" src="${attachment(ID)}">`,
    readHtml: async () => htmlOf([ID, signed(ID)]),
    directory,
    fetch,
  });
  assert.equal(result?.images[0]?.alt, "Settings page");
});

test("a public repository's image with no signed address is fetched from its own address, without a credential", async () => {
  const directory = await inputs();
  const { fetch, calls } = fakeFetch((url) =>
    url === attachment(ID)
      ? new Response(null, {
          status: 302,
          headers: {
            location:
              "https://github-production-user-asset-6210df.s3.amazonaws.com/1/a.png?X-Amz-Signature=s",
          },
        })
      : bytes(PNG),
  );
  const result = await downloadIssueImages({
    body: `![pub](${attachment(ID)})`,
    readHtml: async () => `<p><img src="${attachment(ID)}" alt="pub"></p>`,
    directory,
    fetch,
  });
  assert.equal(result?.images.length, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.init?.headers === undefined));
});

test("a body with no image gives nothing and reads no html", async () => {
  let reads = 0;
  const result = await downloadIssueImages({
    body: "Plain text, a [link](https://example.com/a.png)",
    readHtml: async () => {
      reads += 1;
      return "";
    },
    directory: await inputs(),
    fetch: fakeFetch(() => bytes(PNG)).fetch,
  });
  assert.equal(result, undefined);
  assert.equal(reads, 0);
});

test("an image on another host is refused and never fetched", async () => {
  const { fetch, calls } = fakeFetch(() => bytes(PNG));
  const result = await downloadIssueImages({
    body:
      "![evil](https://evil.example/a.png)\n![http](http://github.com/user-attachments/assets/" +
      ID +
      ")",
    readHtml: async () => "",
    directory: await inputs(),
    fetch,
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(result?.images, []);
  assert.deepEqual(
    result?.failures.map((failure) => failure.reason),
    ["the host is not a GitHub image host", "the address is not HTTPS"],
  );
});

test("a redirect to another host is refused, and the other host is never fetched", async () => {
  const { fetch, calls } = fakeFetch((url) =>
    url === attachment(ID)
      ? new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/a.png" },
        })
      : bytes(PNG),
  );
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)})`,
    readHtml: async () => "",
    directory: await inputs(),
    fetch,
  });
  assert.deepEqual(
    calls.map((call) => call.url),
    [attachment(ID)],
  );
  assert.equal(
    result?.failures[0]?.reason,
    "redirected to a host that is not allowed",
  );
});

test("a file whose signature is not PNG or JPEG is refused whatever its extension", async () => {
  const { fetch } = fakeFetch(() => bytes(Buffer.from("<svg></svg>")));
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)})`,
    readHtml: async () => htmlOf([ID, signed(ID)]),
    directory: await inputs(),
    fetch,
  });
  assert.deepEqual(result?.images, []);
  assert.equal(result?.failures[0]?.reason, "not a PNG or JPEG image");
});

test("a file over the size limit is refused", async () => {
  const { fetch } = fakeFetch(() =>
    bytes(Buffer.concat([PNG, Buffer.alloc(100)])),
  );
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)})`,
    readHtml: async () => htmlOf([ID, signed(ID)]),
    directory: await inputs(),
    fetch,
    limits: { maxBytes: 50 },
  });
  assert.deepEqual(result?.images, []);
  assert.equal(result?.failures[0]?.reason, "larger than 50 bytes");
});

test("images over the count limit are named and not fetched", async () => {
  const ids = [ID, OTHER_ID, "aaaaaaaa-1111-4222-8333-944455566677"];
  const { fetch, calls } = fakeFetch(() => bytes(PNG));
  const result = await downloadIssueImages({
    body: ids.map((id) => `![i](${attachment(id)})`).join("\n"),
    readHtml: async () =>
      htmlOf(...ids.map((id): [string, string] => [id, signed(id)])),
    directory: await inputs(),
    fetch,
    limits: { maxImages: 2 },
  });
  assert.equal(result?.images.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(result?.failures.length, 1);
  assert.equal(result?.failures[0]?.reason, "over the limit of 2 images");
});

test("a download that outlasts the time limit is named, and the images after it with it", async () => {
  const { fetch } = fakeFetch(
    (_url, call) =>
      new Promise<Response>((_resolve, reject) => {
        call.init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  const result = await downloadIssueImages({
    body: `![a](${attachment(ID)})\n![b](${attachment(OTHER_ID)})`,
    readHtml: async () =>
      htmlOf([ID, signed(ID)], [OTHER_ID, signed(OTHER_ID)]),
    directory: await inputs(),
    fetch,
    limits: { totalMs: 30 },
  });
  assert.deepEqual(result?.images, []);
  assert.deepEqual(
    result?.failures.map((failure) => failure.reason),
    ["timed out", "not downloaded: the time limit was reached"],
  );
});

test("an answer other than success is named with its status", async () => {
  const { fetch } = fakeFetch(() => bytes(Buffer.alloc(0), 404));
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)})`,
    readHtml: async () => "",
    directory: await inputs(),
    fetch,
  });
  assert.equal(result?.failures[0]?.reason, "answered 404");
});

test("an unreadable issue html names every image and does not throw", async () => {
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)})`,
    readHtml: async () => {
      throw new Error("gh failed with token ghs_SECRET");
    },
    directory: await inputs(),
    fetch: fakeFetch(() => bytes(PNG)).fetch,
  });
  assert.equal(
    result?.failures[0]?.reason,
    "the issue's rendered text could not be read",
  );
  assert.doesNotMatch(JSON.stringify(result), /ghs_SECRET/u);
});

test("no signed address or query string reaches the failures or the prompt text", async () => {
  const { fetch } = fakeFetch(() => bytes(Buffer.from("nope")));
  const result = await downloadIssueImages({
    body: `![x](${attachment(ID)}?jwt=IN-BODY)`,
    readHtml: async () => htmlOf([ID, signed(ID)]),
    directory: await inputs(),
    fetch,
  });
  const text = renderIssueImages(result!);
  assert.doesNotMatch(
    JSON.stringify(result) + text,
    /SECRET-SIGNATURE|IN-BODY|jwt/u,
  );
});

test("the prompt text lists each file with its alt text and place, and each failure with its reason", async () => {
  const directory = await inputs();
  const { fetch } = fakeFetch((url) =>
    url.includes(ID) ? bytes(PNG) : bytes(Buffer.alloc(0), 404),
  );
  const result = await downloadIssueImages({
    body: `![Home mock-up](${attachment(ID)})\n![Gone](${attachment(OTHER_ID)})`,
    readHtml: async () =>
      htmlOf([ID, signed(ID)], [OTHER_ID, signed(OTHER_ID)]),
    directory,
    fetch,
  });
  const text = renderIssueImages(result!);
  assert.ok(text.includes(join(directory, "image-1.png")));
  assert.ok(text.includes("Home mock-up"));
  assert.ok(text.includes("line 1 of the issue body"));
  assert.ok(text.includes("Gone"));
  assert.ok(text.includes("answered 404"));
  assert.ok(text.includes("read-only"));
  assert.ok(text.includes("mock-up"));
});
