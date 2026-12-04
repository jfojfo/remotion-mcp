import fsp from 'node:fs/promises';
import path from 'node:path';
import {PNG} from 'pngjs';
import {ToolError} from './errors.js';

const glyphs: Record<string, string> = {
	'0': '111101101101111', '1': '010110010010111', '2': '111001111100111',
	'3': '111001111001111', '4': '101101111001001', '5': '111100111001111',
	'6': '111100111101111', '7': '111001001001001', '8': '111101111101111',
	'9': '111101111001111', 'E': '111100110100111', 'R': '110101110101101', 'F': '111100110100100', ':': '000010000010000', '.': '000000000000010',
};

export const assembleContact = async ({dir, output, frames, columns, fps, failedFrames}: {dir: string; output: string; frames: number[]; columns: number; fps: number; failedFrames: Set<number>}) => {
	const images = await Promise.all(frames.map(async frame => failedFrames.has(frame) ? null : PNG.sync.read(await fsp.readFile(path.join(dir, `frame-${frame}.png`)), {checkCRC: true})));
	const sample = images.find(image => image !== null);
	if (!sample) throw new ToolError('RENDER_FAILED', 'No contact sheet frame succeeded');
	const {width, height} = sample;
	const cols = Math.min(columns, images.length);
	const rows = Math.ceil(images.length / cols);
	const sheetWidth = width * cols;
	const sheetHeight = (height + 24) * rows;
	if (images.some(p => p && (p.width !== width || p.height !== height)) || sheetWidth * sheetHeight > 16_000_000) throw new ToolError('VERIFY_FAILED', 'Contact sheet dimensions are inconsistent or exceed the pixel limit');
	const png = new PNG({width: sheetWidth, height: sheetHeight});
	png.data.fill(255);
	const cells = frames.map((frame, i) => {
		const x = (i % cols) * width;
		const y = Math.floor(i / cols) * (height + 24);
		const image = images[i];
		if (image) PNG.bitblt(image, png, 0, 0, width, height, x, y + 24);
		const label = image ? `F${frame} ${(frame / fps).toFixed(3)}` : `ERR F${frame}`;
		for (const [offset, char] of [...label].entries()) {
			const glyph = glyphs[char];
			if (!glyph) continue;
			for (let bit = 0; bit < 15; bit++) if (glyph[bit] === '1') {
				for (let dx = 0; dx < 2; dx++) for (let dy = 0; dy < 2; dy++) {
					const px = x + 4 + offset * 8 + (bit % 3) * 2 + dx;
					const py = y + 7 + Math.floor(bit / 3) * 2 + dy;
					if (px >= x + width) continue;
					const index = (py * png.width + px) * 4;
					png.data[index] = png.data[index + 1] = png.data[index + 2] = 0;
				}
			}
		}
		return {frame, seconds: frame / fps, x, y: y + 24, width, height};
	});
	await fsp.writeFile(output, PNG.sync.write(png), {mode: 0o600});
	return cells;
};
