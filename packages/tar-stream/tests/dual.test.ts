import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import * as tar from "@archiver/tar-stream";

test("write and read huge archive", () => {
  const pack = tar.pack();
  const extract = tar.extract();

  extract.on("entry", function (header, stream, next) {
    let size = 0;

    stream.on("data", function (data) {
      size += data.byteLength;
    });

    stream.on("end", function () {
      assert.strictEqual(size, header.size);
      next();
    });
  });

  pack.pipe(extract, function (err) {
    assert.ok(!err);
  });

  const entry = pack.entry({
    name: "huge.txt",
    size: 10 * 1024 * 1024 * 1024,
  });

  const buf = Buffer.alloc(1024 * 1024);

  let pushed = 0;

  const rs = new Readable({
    read() {
      this.push(buf);
      pushed += buf.byteLength;
      if (pushed === entry.header.size) this.push(null);
    },
  });

  rs.pipe(entry);
  pack.finalize();
});
