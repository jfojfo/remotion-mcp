import React from 'react';
import {Composition} from 'remotion';
// This package is intentionally not declared or installed.
import {nothing} from 'remotion-mcp-package-that-does-not-exist';

const Comp: React.FC = () => <div>{String(nothing)}</div>;

export const RemotionRoot: React.FC = () => {
	return <Composition id="MissingImport" component={Comp} width={320} height={180} fps={30} durationInFrames={30} />;
};
