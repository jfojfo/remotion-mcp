import React from 'react';
import {AbsoluteFill, Composition} from 'remotion';

const Empty: React.FC = () => <AbsoluteFill />;

export const RemotionRoot: React.FC = () => {
	return (
		<Composition
			id="HangMeta"
			component={Empty}
			width={320}
			height={180}
			fps={30}
			durationInFrames={30}
			// Never resolves: evaluating compositions hangs until the service timeout.
			calculateMetadata={() => new Promise(() => undefined)}
		/>
	);
};
