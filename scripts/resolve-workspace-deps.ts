import { readFileSync, writeFileSync } from "node:fs";

interface PackageJson {
  version: string;
  dependencies: Record<string, string>;
}

const readPackage = (dir: string): PackageJson =>
  JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8"));

const archiver = readPackage("archiver");

archiver.dependencies["@archiver/tar-stream"] =
  readPackage("tar-stream").version;
archiver.dependencies["@archiver/zip-stream"] =
  readPackage("zip-stream").version;

writeFileSync(
  "packages/archiver/package.json",
  `${JSON.stringify(archiver, null, 2)}\n`,
);
