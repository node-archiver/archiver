import { Readable, Writable, type WritableOptions } from "node:stream";

import * as headers from "./lib/headers.ts";

const EMPTY = Buffer.alloc(0);

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(data as Uint8Array);
}

class BufferList {
  buffered: number;
  shifted: number;

  private _queue: (Buffer | null)[];
  private _head: number;
  private _offset: number;

  constructor() {
    this.buffered = 0;
    this.shifted = 0;
    this._queue = [];
    this._head = 0;
    this._offset = 0;
  }

  push(buffer: Buffer): void {
    this.buffered += buffer.byteLength;
    this._queue.push(buffer);
  }

  shiftFirst(size: number): Buffer | null {
    return this.buffered === 0 ? null : this._next(size);
  }

  shift(size: number): Buffer | null {
    if (size > this.buffered) return null;
    if (size === 0) return EMPTY;

    let chunk = this._next(size);

    if (size === chunk.byteLength) return chunk; // likely case

    const chunks = [chunk];

    while ((size -= chunk.byteLength) > 0) {
      chunk = this._next(size);
      chunks.push(chunk);
    }

    return Buffer.concat(chunks);
  }

  _next(size: number): Buffer {
    const buf = this._queue[this._head]!;
    const rem = buf.byteLength - this._offset;

    if (size >= rem) {
      const sub = this._offset
        ? buf.subarray(this._offset, buf.byteLength)
        : buf;

      this._queue[this._head] = null;
      this._head++;

      if (this._head === this._queue.length) {
        this._queue = [];
        this._head = 0;
      } else if (this._head > 1024 && this._head * 2 >= this._queue.length) {
        this._queue = this._queue.slice(this._head);
        this._head = 0;
      }

      this._offset = 0;
      this.buffered -= rem;
      this.shifted += rem;
      return sub;
    }

    this.buffered -= size;
    this.shifted += size;

    return buf.subarray(this._offset, (this._offset += size));
  }
}

function overflow(size: number): number {
  size &= 511;
  return size && 512 - size;
}

interface TarExtractSourceHeader {
  size: number;
  name: string;
}

class TarExtractSource extends Readable {
  private _parent: TarExtract;
  private _ended: boolean;
  header: TarExtractSourceHeader;
  offset: number;

  constructor(
    self: TarExtract,
    header: TarExtractSourceHeader,
    offset: number,
  ) {
    super();

    this.header = header;
    this.offset = offset;

    this._parent = self;
    this._ended = false;
  }

  _read(): void {
    if (this.header.size === 0) {
      this._pushEnd();
    }
    if (this._parent._stream === this) {
      this._parent._update();
    }
  }

  _pushEnd(): void {
    if (this._ended) return;
    this._ended = true;
    this.push(null);
  }

  _detach(): void {
    if (this._parent._stream === this) {
      this._parent._stream = null;
      this._parent._missing = overflow(this.header.size);
      this._parent._update();
    }
  }

  _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    if (error) {
      this._parent.destroy(error);
    } else if (!this._ended) {
      this._parent.destroy();
    }

    this._detach();

    callback(error ?? null);
  }
}

interface TarExtractOptions extends WritableOptions {
  filenameEncoding?: string;
  allowUnknownFormat?: boolean;
}

class TarExtract extends Writable {
  private _buffer: BufferList;
  private _offset: number;
  private _stream: null | TarExtractSource;
  private _missing: number;
  private _longHeader: boolean;
  private _callback: null | ((err?: Error | null) => void);
  private _locked: boolean;
  private _finished: boolean;
  private _header: headers.DecodedHeader | null;
  private _pax: null | Record<string, string>;
  private _paxGlobal: null | Record<string, string>;
  private _gnuLongPath: null | string;
  private _gnuLongLinkPath: null | string;
  private _filenameEncoding: string;
  private _allowUnknownFormat: boolean;
  private _unlockBound: (err?: Error) => void;

  constructor(opts?: TarExtractOptions) {
    super(opts);

    if (!opts) opts = {};

    this._buffer = new BufferList();
    this._offset = 0;
    this._header = null;
    this._stream = null;
    this._missing = 0;
    this._longHeader = false;
    this._callback = null;
    this._locked = false;
    this._finished = false;
    this._pax = null;
    this._paxGlobal = null;
    this._gnuLongPath = null;
    this._gnuLongLinkPath = null;
    this._filenameEncoding = opts.filenameEncoding || "utf-8";
    this._allowUnknownFormat = !!opts.allowUnknownFormat;
    this._unlockBound = this._unlock.bind(this);
  }

  _unlock(err?: Error): void {
    this._locked = false;

    if (this.destroyed) return;

    if (err) {
      this._continueWrite(err);
      return;
    }

    this._update();
  }

  _consumeHeader(): boolean {
    if (this._locked) return false;

    this._offset = this._buffer.shifted;

    try {
      this._header = headers.decode(
        this._buffer.shift(512),
        this._filenameEncoding,
        this._allowUnknownFormat,
      );
    } catch (err) {
      this._continueWrite(err);
      return false;
    }

    if (!this._header) return true;

    switch (this._header.type) {
      case "gnu-long-path":
      case "gnu-long-link-path":
      case "pax-global-header":
      case "pax-header":
        this._longHeader = true;
        this._missing = this._header.size;
        return true;
    }

    this._locked = true;
    this._applyLongHeaders();

    if (this._header.size === 0 || this._header.type === "directory") {
      this.emit("entry", this._header, this._createStream(), this._unlockBound);
      return true;
    }

    this._stream = this._createStream();
    this._missing = this._header.size;

    this.emit("entry", this._header, this._stream, this._unlockBound);
    return true;
  }

  _applyLongHeaders(): void {
    if (this._gnuLongPath) {
      this._header.name = this._gnuLongPath;
      this._gnuLongPath = null;
    }

    if (this._gnuLongLinkPath) {
      this._header.linkname = this._gnuLongLinkPath;
      this._gnuLongLinkPath = null;
    }

    if (this._pax) {
      if (this._pax.path) this._header.name = this._pax.path;
      if (this._pax.linkpath) this._header.linkname = this._pax.linkpath;
      if (this._pax.size) this._header.size = parseInt(this._pax.size, 10);
      this._header.pax = this._pax;
      this._pax = null;
    }
  }

  _decodeLongHeader(buf: Buffer): void {
    switch (this._header.type) {
      case "gnu-long-path":
        this._gnuLongPath = headers.decodeLongPath(buf, this._filenameEncoding);
        break;
      case "gnu-long-link-path":
        this._gnuLongLinkPath = headers.decodeLongPath(
          buf,
          this._filenameEncoding,
        );
        break;
      case "pax-global-header":
        this._paxGlobal = headers.decodePax(buf);
        break;
      case "pax-header":
        this._pax =
          this._paxGlobal === null
            ? headers.decodePax(buf)
            : Object.assign({}, this._paxGlobal, headers.decodePax(buf));
        break;
    }
  }

  _consumeLongHeader(): boolean {
    this._longHeader = false;
    this._missing = overflow(this._header.size);

    const buf = this._buffer.shift(this._header.size);

    try {
      this._decodeLongHeader(buf);
    } catch (err) {
      this._continueWrite(err);
      return false;
    }

    return true;
  }

  _consumeStream(): boolean {
    const buf = this._buffer.shiftFirst(this._missing);
    if (buf === null) return false;

    this._missing -= buf.byteLength;
    const drained = this._stream.push(buf);

    if (this._missing === 0) {
      this._stream._pushEnd();
      if (drained) this._stream._detach();
      return drained && this._locked === false;
    }

    return drained;
  }

  _createStream(): TarExtractSource {
    return new TarExtractSource(this, this._header, this._offset);
  }

  _update(): boolean {
    while (this._buffer.buffered > 0 && !this.destroyed) {
      if (this._missing > 0) {
        if (this._stream !== null) {
          if (this._consumeStream() === false) return;
          continue;
        }

        if (this._longHeader === true) {
          if (this._missing > this._buffer.buffered) break;
          if (this._consumeLongHeader() === false) return false;
          continue;
        }

        const ignore = this._buffer.shiftFirst(this._missing);
        if (ignore !== null) this._missing -= ignore.byteLength;
        continue;
      }

      if (this._buffer.buffered < 512) break;
      if (this._stream !== null || this._consumeHeader() === false) return;
    }

    if (!this.destroyed) this._continueWrite(null);
  }

  _continueWrite(err?: Error | null): void {
    const callback = this._callback;
    this._callback = null;

    if (callback) {
      callback(err);
      return;
    }

    if (err) {
      this.destroy(err);
    }
  }

  _write(
    data: unknown,
    _encoding: BufferEncoding,
    callback: (err?: Error | null) => void,
  ): void {
    this._callback = callback;
    this._buffer.push(toBuffer(data));

    queueMicrotask(() => {
      if (!this.destroyed) this._update();
    });
  }

  _final(callback: (err?: Error | null) => void): void {
    this._finished = this._missing === 0 && this._buffer.buffered === 0;
    callback(this._finished ? null : new Error("Unexpected end of data"));
  }

  _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    const stream = this._stream;
    this._stream = null;

    if (stream) {
      stream.destroy(error ?? undefined);
    }

    this._continueWrite(error ?? null);

    callback(error ?? null);
  }

  [Symbol.asyncIterator]() {
    let error: Error | null = null;
    let closed = false;

    let promiseResolve:
      | null
      | ((result: { value: unknown; done: boolean }) => void) = null;
    let promiseReject: null | ((err: unknown) => void) = null;

    let entryStream: TarExtractSource | null = null;
    let entryCallback: null | ((err?: Error | null) => void) = null;

    const consumeCallback = (err?: Error | null): void => {
      if (!entryCallback) return;
      const callback = entryCallback;
      entryCallback = null;
      callback(err);
    };

    const onnext = (
      resolve: (result: { value: unknown; done: boolean }) => void,
      reject: (err: unknown) => void,
    ): void => {
      if (error) {
        reject(error);
        return;
      }

      if (entryStream) {
        resolve({ value: entryStream, done: false });
        entryStream = null;
        return;
      }

      promiseResolve = resolve;
      promiseReject = reject;

      consumeCallback(null);

      if (this._finished && promiseResolve) {
        promiseResolve({ value: undefined, done: true });
        promiseResolve = promiseReject = null;
      }
    };

    const onentry = (
      _header: unknown,
      stream: TarExtractSource,
      callback: (err?: Error | null) => void,
    ): void => {
      entryCallback = callback;
      stream.on("error", () => {}); // no way around this due to tick sillyness

      if (promiseResolve) {
        promiseResolve({ value: stream, done: false });
        promiseResolve = promiseReject = null;
      } else {
        entryStream = stream;
      }
    };

    const onclose = (): void => {
      closed = true;
      consumeCallback(error);
      if (!promiseResolve) return;
      if (error) promiseReject?.(error);
      else promiseResolve({ value: undefined, done: true });
      promiseResolve = promiseReject = null;
    };

    const destroy = (
      err?: Error | null,
    ): Promise<{ value: undefined; done: true }> => {
      this.destroy(err ?? undefined);
      consumeCallback(err);

      return new Promise<{ value: undefined; done: true }>(
        (resolve, reject) => {
          if (closed) {
            if (err) reject(err);
            else resolve({ value: undefined, done: true });
            return;
          }

          this.once("close", function () {
            if (err) reject(err);
            else resolve({ value: undefined, done: true });
          });
        },
      );
    };

    this.on("entry", onentry);
    this.on("error", (err) => {
      error = err;
    });
    this.on("close", onclose);

    return {
      [Symbol.asyncIterator]: (): TarExtract => this,
      next(): Promise<{ value: TarExtractSource; done: boolean }> {
        return new Promise<{ value: TarExtractSource; done: boolean }>(onnext);
      },
      return(): Promise<{ value: undefined; done: true }> {
        return destroy(null);
      },
      throw(err?: Error): Promise<{ value: undefined; done: true }> {
        return destroy(err);
      },
    };
  }
}

function extract(opts?: TarExtractOptions): TarExtract {
  return new TarExtract(opts);
}

export { extract, type TarExtract, type TarExtractOptions };
