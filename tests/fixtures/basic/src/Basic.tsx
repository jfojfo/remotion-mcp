import React, {useEffect, useState} from 'react';
import {
	AbsoluteFill,
	continueRender,
	delayRender,
	Html5Audio,
	staticFile,
	useCurrentFrame,
} from 'remotion';

export type BasicProps = {title: string};
export const basicSchemaDefaults: BasicProps = {title: 'Hello'};

const fontFamily = 'FixtureSans';

const useLocalFont = () => {
	const [handle] = useState(() => delayRender('Loading local font'));
	useEffect(() => {
		const font = new FontFace(fontFamily, `url(${staticFile('DejaVuSans.ttf')})`);
		font
			.load()
			.then(() => {
				document.fonts.add(font);
				continueRender(handle);
			})
			.catch((err) => {
				console.error('Font failed to load', err);
				continueRender(handle);
			});
	}, [handle]);
};

// Visual markers used by tests:
// - frames 0-29: red square at (20,20)-(120,120); frames 30+: blue square.
// - green bar at y=320..340 whose width is 20px per title character (max 600).
export const Basic: React.FC<BasicProps> = ({title}) => {
	useLocalFont();
	const frame = useCurrentFrame();
	const markerColor = frame < 30 ? '#ff0000' : '#0000ff';
	return (
		<AbsoluteFill style={{backgroundColor: '#ffffff'}}>
			<div
				style={{
					position: 'absolute',
					left: 20,
					top: 20,
					width: 100,
					height: 100,
					backgroundColor: markerColor,
				}}
			/>
			<div
				style={{
					position: 'absolute',
					left: 160,
					top: 40,
					fontFamily,
					fontSize: 48,
					color: '#000000',
				}}
			>
				{title}
			</div>
			<div
				style={{
					position: 'absolute',
					left: 20,
					top: 320,
					height: 20,
					width: Math.min(600, title.length * 20),
					backgroundColor: '#00ff00',
				}}
			/>
			<Html5Audio src={staticFile('tone.wav')} />
		</AbsoluteFill>
	);
};
