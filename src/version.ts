import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const pkg = JSON.parse(
	fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
) as {name: string; version: string};

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;
