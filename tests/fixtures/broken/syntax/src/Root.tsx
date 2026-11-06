import React from 'react';
import {Composition} from 'remotion';
import {Broken} from './Broken';

export const RemotionRoot: React.FC = () => {
	return <Composition id="Broken" component={Broken} width={320} height={180} fps={30} durationInFrames={30} />;
};
