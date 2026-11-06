import React from 'react';
import {AbsoluteFill, Composition, Img, staticFile} from 'remotion';

const MissingAsset: React.FC = () => (
	<AbsoluteFill>
		<Img src={staticFile('does-not-exist.png')} />
	</AbsoluteFill>
);

export const RemotionRoot: React.FC = () => {
	return <Composition id="MissingAsset" component={MissingAsset} width={320} height={180} fps={30} durationInFrames={30} />;
};
