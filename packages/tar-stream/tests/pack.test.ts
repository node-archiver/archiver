import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";

import * as tar from "@archiver/tar-stream";

import * as fixtures from "./fixtures/index.ts";

test("one-file", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "test.txt",
      mtime: new Date(1387580181000),
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
    },
    "hello world\n",
  );

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.ONE_FILE_TAR));
});

test("multi-file", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "file-1.txt",
      mtime: new Date(1387580181000),
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
    },
    "i am file-1\n",
  );

  pack
    .entry({
      name: "file-2.txt",
      mtime: new Date(1387580181000),
      mode: 0o644,
      size: 12,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
    })
    .end("i am file-2\n");

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.MULTI_FILE_TAR));
});

test("pax", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "pax.txt",
      mtime: new Date(1387580181000),
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
      pax: { special: "sauce" },
    },
    "hello world\n",
  );

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.PAX_TAR));
});

test("types", async function () {
  const pack = tar.pack();

  pack.entry({
    name: "directory",
    mtime: new Date(1387580181000),
    type: "directory",
    mode: 0o755,
    uname: "maf",
    gname: "staff",
    uid: 501,
    gid: 20,
  });

  pack.entry({
    name: "directory-link",
    mtime: new Date(1387580181000),
    type: "symlink",
    linkname: "directory",
    mode: 0o755,
    uname: "maf",
    gname: "staff",
    uid: 501,
    gid: 20,
    size: 9, // Should convert to zero
  });

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.TYPES_TAR));
});

test("empty directory body is valid", () => {
  return new Promise<void>((resolve) => {
    const pack = tar.pack();

    pack.entry(
      {
        name: "directory",
        mtime: new Date(1387580181000),
        type: "directory",
        mode: 0o755,
        uname: "maf",
        gname: "staff",
        uid: 501,
        gid: 20,
      },
      "",
    );

    pack.finalize();

    pack.resume();

    pack.on("error", () => assert.fail("should not throw"));
    pack.on("close", () => {
      assert.ok(true);
      resolve();
    });
  });
});

test("long-name", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "my/file/is/longer/than/100/characters/and/should/use/the/prefix/header/foobarbaz/foobarbaz/foobarbaz/foobarbaz/foobarbaz/foobarbaz/filename.txt",
      mtime: new Date(1387580181000),
      type: "file",
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
    },
    "hello long name\n",
  );

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.LONG_NAME_TAR));
});

test("large-uid-gid", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "test.txt",
      mtime: new Date(1387580181000),
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 1000000001,
      gid: 1000000002,
    },
    "hello world\n",
  );

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.LARGE_UID_GID));
});

test("unicode", async function () {
  const pack = tar.pack();

  pack.entry(
    {
      name: "høstål.txt",
      mtime: new Date(1387580181000),
      type: "file",
      mode: 0o644,
      uname: "maf",
      gname: "staff",
      uid: 501,
      gid: 20,
    },
    "høllø\n",
  );

  pack.finalize();

  const data = await buffer(pack);
  assert.strictEqual(data.length & 511, 0);
  assert.deepStrictEqual(data, fs.readFileSync(fixtures.UNICODE_TAR));
});

test("backpressure", () => {
  return new Promise<void>((resolve) => {
    const slowStream = new Writable({
      highWaterMark: 1,

      write(_data, _encoding, cb) {
        setImmediate(cb);
      },
    });

    slowStream.on("finish", () => {
      assert.ok(true);
      resolve();
    });

    const pack = tar.pack();

    let later = false;

    setImmediate(() => {
      later = true;
    });

    pack.on("end", () => assert.ok(later)).pipe(slowStream);

    let i = 0;
    const next = () => {
      if (++i < 25) {
        const header = {
          name: `file${i}.txt`,
          mtime: new Date(1387580181000),
          mode: 0o644,
          uname: "maf",
          gname: "staff",
          uid: 501,
          gid: 20,
        };

        const buffer = Buffer.alloc(1024);

        pack.entry(header, buffer, next);
      } else {
        pack.finalize();
      }
    };

    next();
  });
});

test("queued entries preserve order", async () => {
  const pack = tar.pack();

  const first = pack.entry({ name: "a.txt", size: 4 });
  const second = pack.entry({ name: "b.txt", size: 4 });
  pack.entry({ name: "d/", type: "directory" }, "");
  const third = pack.entry({ name: "c.txt", size: 4 });

  second.write("BBBB");
  second.end();
  third.write("CCCC");
  third.end();
  first.write("AAAA");
  first.end();

  pack.finalize();

  const data = await buffer(pack);
  const extract = tar.extract();
  const entries: [string, string, string][] = [];

  await new Promise<void>((resolve, reject) => {
    extract.on("entry", (header, stream, next) => {
      buffer(stream).then((chunk) => {
        entries.push([header.name, header.type, chunk.toString()]);
        next();
      }, reject);
    });
    extract.on("error", reject);
    extract.on("finish", resolve);
    extract.end(data);
  });

  assert.deepStrictEqual(entries, [
    ["a.txt", "file", "AAAA"],
    ["b.txt", "file", "BBBB"],
    ["d/", "directory", ""],
    ["c.txt", "file", "CCCC"],
  ]);
});

test("destroy propagates to active and pending entries", async () => {
  const pack = tar.pack({ highWaterMark: 16 });
  const errors: string[] = [];
  const entryCalls: (string | null)[] = [];
  const writeCalls: (string | null)[] = [];

  pack.on("error", (err) => errors.push(`pack:${err.message}`));

  const active = pack.entry({ name: "active.bin", size: 1024 * 1024 }, (err) =>
    entryCalls.push(err?.message ?? null),
  );
  const pending = pack.entry({ name: "pending.bin", size: 4 }, (err) =>
    entryCalls.push(err?.message ?? null),
  );

  active.on("error", (err) => errors.push(`active:${err.message}`));
  pending.on("error", (err) => errors.push(`pending:${err.message}`));

  pending.write(Buffer.from("abcd"), (err) =>
    writeCalls.push(err?.message ?? null),
  );
  active.write(Buffer.alloc(1024 * 1024), (err) =>
    writeCalls.push(err?.message ?? null),
  );

  await new Promise((resolve) => setImmediate(resolve));

  pack.destroy(new Error("pack boom"));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(errors.sort(), [
    "active:pack boom",
    "pack:pack boom",
    "pending:pack boom",
  ]);
  assert.deepStrictEqual(entryCalls, ["pack boom", "pack boom"]);
  assert.deepStrictEqual(writeCalls, ["pack boom", "pack boom"]);
});

test("destroying pack without error does not emit errors", async () => {
  const pack = tar.pack({ highWaterMark: 16 });
  const errors: string[] = [];
  const entryCalls: (string | null)[] = [];
  const writeCalls: (string | null)[] = [];

  pack.on("error", (err) => errors.push(err.message));

  const active = pack.entry({ name: "active.bin", size: 1024 * 1024 }, (err) =>
    entryCalls.push(err?.message ?? null),
  );
  const pending = pack.entry({ name: "pending.txt", size: 4 }, (err) =>
    entryCalls.push(err?.message ?? null),
  );

  active.on("error", (err) => errors.push(`active:${err.message}`));
  pending.on("error", (err) => errors.push(`pending:${err.message}`));

  pending.write("abcd", (err) => writeCalls.push(err?.message ?? null));
  active.write(Buffer.alloc(1024 * 1024), (err) =>
    writeCalls.push(err?.message ?? null),
  );

  await new Promise((resolve) => setImmediate(resolve));

  pack.destroy();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(entryCalls, [
    "tar entry destroyed",
    "tar entry destroyed",
  ]);
  assert.deepStrictEqual(writeCalls, [
    "tar entry destroyed",
    "tar entry destroyed",
  ]);
  assert.ok(active.destroyed);
  assert.ok(pending.destroyed);
});
