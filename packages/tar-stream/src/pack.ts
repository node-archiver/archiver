import { constants } from "node:fs";
import { Readable, Writable, type ReadableOptions } from "node:stream";

import * as headers from "./lib/headers.ts";
import type { HeaderType, TarHeader } from "./lib/headers.ts";

const DMODE = 0o755;
const FMODE = 0o644;

const END_OF_TAR = Buffer.alloc(1024);

function modeToType(mode: number): HeaderType {
  switch (mode & constants.S_IFMT) {
    case constants.S_IFBLK:
      return "block-device";
    case constants.S_IFCHR:
      return "character-device";
    case constants.S_IFDIR:
      return "directory";
    case constants.S_IFIFO:
      return "fifo";
    case constants.S_IFLNK:
      return "symlink";
  }

  return "file";
}

function overflow(self: TarPack, size: number): void {
  size &= 511;
  if (size) self.push(END_OF_TAR.subarray(0, 512 - size));
}

function toBuffer(data: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") return Buffer.from(data, encoding);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(data as Uint8Array);
}

interface TarPackSinkHeader {
  type: HeaderType;
  linkname: string;
  size: number;
}

interface PendingWrite {
  chunk: Buffer;
  callback: (err?: Error | null) => void;
}

class TarPackSink extends Writable {
  written: number;
  header: TarPackSinkHeader;

  private _isLinkname: boolean;
  private _isVoid: boolean;
  private _finished: boolean;
  private _active: boolean;
  private _pack: TarPack;
  private _linkname: Buffer | null;
  private _callback: null | ((err?: Error | null) => void);
  private _pendingWrite: PendingWrite | null;
  private _pendingFinal: null | ((err?: Error | null) => void);
  private _drainCallback: null | ((err?: Error | null) => void);

  constructor(
    pack: TarPack,
    header: TarPackSinkHeader,
    callback?: (err: Error | null) => void,
  ) {
    super();

    this.written = 0;
    this.header = header;

    this._callback = callback ?? null;
    this._linkname = null;
    this._isLinkname = header.type === "symlink" && !header.linkname;
    this._isVoid = header.type !== "file" && header.type !== "contiguous-file";
    this._finished = false;
    this._active = false;
    this._pack = pack;
    this._pendingWrite = null;
    this._pendingFinal = null;
    this._drainCallback = null;

    if (this._pack._stream === null) {
      this._pack._stream = this;
      queueMicrotask(() => this._activate());
    } else {
      this._pack._pending.push(this);
    }
  }

  _activate(): void {
    if (this.destroyed) return;

    if (this._pack.destroyed) {
      this.destroy(new Error("pack stream destroyed"));
      return;
    }

    if (this._pack._finalized) {
      this.destroy(new Error("pack stream is already finalized"));
      return;
    }

    this._pack._stream = this;
    this._active = true;

    if (!this._isLinkname) {
      this._pack._encode(this.header);
    }

    if (this._isVoid) {
      if (this._pendingWrite) {
        const pending = this._pendingWrite;
        this._pendingWrite = null;
        if (pending.chunk.byteLength > 0) {
          this._writeChunk(pending.chunk, pending.callback);
          return;
        }
        pending.callback(null);

        if (this.destroyed || this.errored || this._finished) return;
        if (this.writableEnded) return;
      }

      if (this._pendingFinal) {
        const callback = this._pendingFinal;
        this._pendingFinal = null;
        this._finishFinal(callback);
        return;
      }

      if (!this._finished) {
        this._finish();
        this._continuePack(null);
      }
      return;
    }

    if (this._pendingWrite) {
      const pending = this._pendingWrite;
      this._pendingWrite = null;
      this._writeChunk(pending.chunk, pending.callback);
      return;
    }

    if (this._pendingFinal) {
      const callback = this._pendingFinal;
      this._pendingFinal = null;
      this._finishFinal(callback);
      return;
    }
  }

  _write(
    data: unknown,
    encoding: BufferEncoding,
    callback: (err?: Error | null) => void,
  ): void {
    const chunk = toBuffer(data, encoding);

    if (!this._active) {
      this._pendingWrite = { chunk, callback };
      return;
    }

    this._writeChunk(chunk, callback);
  }

  private _writeChunk(
    data: Buffer,
    callback: (err?: Error | null) => void,
  ): void {
    if (this._isLinkname) {
      this._linkname = this._linkname
        ? Buffer.concat([this._linkname, data])
        : data;

      callback(null);
      return;
    }

    if (this._isVoid) {
      if (data.byteLength > 0) {
        callback(new Error("No body allowed for this entry"));
        return;
      }
      callback(null);
      return;
    }

    this.written += data.byteLength;
    if (this._pack.push(data)) {
      callback(null);
      return;
    }

    this._drainCallback = callback;
    this._pack._drain = () => {
      if (this._drainCallback === null) return;
      const callback = this._drainCallback;
      this._drainCallback = null;
      callback(null);
    };
  }

  private _finishFinal(callback: (err?: Error | null) => void): void {
    if (this.written !== this.header.size) {
      // corrupting tar
      callback(new Error("Size mismatch"));
      return;
    }

    this._finish();
    callback(null);
  }

  _final(callback: (err?: Error | null) => void): void {
    if (!this._active) {
      this._pendingFinal = callback;
      return;
    }

    this._finishFinal(callback);
  }

  private _finish(): void {
    if (this._finished) return;
    this._finished = true;

    if (this._isLinkname) {
      this.header.linkname = this._linkname
        ? this._linkname.toString("utf-8")
        : "";
      this._pack._encode(this.header);
    }

    overflow(this._pack, this.header.size);

    this._pack._done(this);
  }

  _continuePack(err: Error | null): void {
    if (this._callback === null) return;

    const callback = this._callback;
    this._callback = null;

    callback(err);
  }

  _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    const err = this._finished
      ? null
      : (error ?? new Error("tar entry destroyed"));

    if (this._pendingWrite) {
      const pending = this._pendingWrite;
      this._pendingWrite = null;
      pending.callback(err);
    }

    if (this._drainCallback) {
      const drain = this._drainCallback;
      this._drainCallback = null;
      drain(err);
    }

    this._pendingFinal = null;

    if (error || !this._finished) {
      this._pack.destroy(error ?? undefined);
    }

    this._pack._done(this);

    this._continuePack(err);

    callback(error ?? null);
  }
}

interface TarPackOptions extends ReadableOptions {}

class TarPack extends Readable {
  _drain: null | ((err?: Error | null) => void);
  _finalized: boolean;
  _finalizing: boolean;
  _pending: TarPackSink[];
  _stream: TarPackSink | null;

  constructor(opts?: Partial<TarPackOptions>) {
    super(opts);

    this._drain = null;
    this._finalized = false;
    this._finalizing = false;
    this._pending = [];
    this._stream = null;
  }

  entry(
    header: Partial<TarHeader>,
    callback?: (err?: Error | null) => void,
  ): TarPackSink;
  entry(
    header: Partial<TarHeader>,
    buffer: string | Buffer,
    callback?: (err?: Error | null) => void,
  ): TarPackSink;

  entry(
    header: Partial<TarHeader> & { type: HeaderType; linkname: string },
    bufferOrCallback?: string | Buffer | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): TarPackSink {
    if (this._finalized || this.destroyed) {
      throw new Error("already finalized or destroyed");
    }

    if (typeof bufferOrCallback === "function") {
      callback = bufferOrCallback;
      bufferOrCallback = null;
    }

    if (!callback) callback = () => {};

    const normalizedHeader = { size: 0, ...header };

    if (normalizedHeader.type === "symlink") normalizedHeader.size = 0;
    if (!normalizedHeader.type)
      normalizedHeader.type = modeToType(normalizedHeader.mode);
    if (!normalizedHeader.mode)
      normalizedHeader.mode =
        normalizedHeader.type === "directory" ? DMODE : FMODE;
    if (!normalizedHeader.uid) normalizedHeader.uid = 0;
    if (!normalizedHeader.gid) normalizedHeader.gid = 0;
    if (!normalizedHeader.mtime) normalizedHeader.mtime = new Date();

    let buffer: Buffer | null = null;

    if (typeof bufferOrCallback === "string") {
      buffer = Buffer.from(bufferOrCallback);
    } else if (Buffer.isBuffer(bufferOrCallback)) {
      buffer = bufferOrCallback;
    }

    if (buffer !== null) {
      normalizedHeader.size = buffer.byteLength;
    }

    const sink = new TarPackSink(this, normalizedHeader, callback);

    if (buffer !== null) {
      sink.write(buffer);
      sink.end();
    }

    return sink;
  }

  finalize(): void {
    if (this._stream || this._pending.length > 0) {
      this._finalizing = true;
      return;
    }

    if (this._finalized || this.destroyed) return;
    this._finalized = true;

    this.push(END_OF_TAR);
    this.push(null);
  }

  _done(stream: TarPackSink): void {
    if (stream !== this._stream) return;

    this._stream = null;

    if (this.destroyed) return;

    if (this._finalizing) this.finalize();
    if (this._pending.length) {
      const next = this._pending.shift()!;
      this._stream = next;
      next._activate();
    }
  }

  _encode(header: TarHeader): void {
    if (!header.pax) {
      const buf = headers.encode(header);
      if (buf) {
        this.push(buf);
        return;
      }
    }
    this._encodePax(header);
  }

  _encodePax(header: TarHeader): void {
    const paxHeader = headers.encodePax({
      name: header.name,
      linkname: header.linkname,
      pax: header.pax,
    });

    const newHeader: Omit<TarHeader, "pax" | "typeflag"> = {
      name: "PaxHeader",
      mode: header.mode,
      uid: header.uid,
      gid: header.gid,
      size: paxHeader.byteLength,
      mtime: header.mtime,
      type: "pax-header",
      linkname: header.linkname && "PaxHeader",
      uname: header.uname,
      gname: header.gname,
      devmajor: header.devmajor,
      devminor: header.devminor,
    };

    this.push(headers.encode(newHeader));
    this.push(paxHeader);
    overflow(this, paxHeader.byteLength);

    newHeader.size = header.size;
    newHeader.type = header.type;
    this.push(headers.encode(newHeader));
  }

  _doDrain(): void {
    const drain = this._drain;
    if (drain === null) return;
    this._drain = null;
    drain(null);
  }

  _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    if (this._stream) {
      const stream = this._stream;
      this._stream = null;
      stream.destroy(error ?? undefined);
    }

    while (this._pending.length) {
      const stream = this._pending.shift()!;
      stream.destroy(error ?? undefined);
    }

    this._drain = null;

    callback(error ?? null);
  }

  _read(): void {
    this._doDrain();
  }
}

function pack(opts?: Partial<TarPackOptions>): TarPack {
  return new TarPack(opts);
}

export { pack, type TarPack, type TarPackOptions };
