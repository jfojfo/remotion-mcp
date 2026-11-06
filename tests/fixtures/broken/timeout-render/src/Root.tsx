import React, {useState} from 'react';
import {AbsoluteFill, Composition, delayRender} from 'remotion';

// delayRender() is never cleared, so every frame waits forever.
const Hang: React.FC = () => {
	useState(() => delayRender('This never finishes', {timeoutInMilliseconds: 10 * 60_000}));
	return <AbsoluteFill style={{backgroundColor: '#000'}} />;
};

export const RemotionRoot: React.FC = () => {
	return <Composition id="Hang" component={Hang} width={320} height={180} fps={30} durationInFrames={30} />;
};
