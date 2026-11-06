import React from 'react';
import {Composition} from 'remotion';
import {Basic, basicSchemaDefaults} from './Basic';
import {Dynamic, calculateDynamicMetadata} from './Dynamic';
import {Shapes} from './Shapes';

export const RemotionRoot: React.FC = () => {
	return (
		<>
			<Composition
				id="Basic"
				component={Basic}
				width={640}
				height={360}
				fps={30}
				durationInFrames={60}
				defaultProps={basicSchemaDefaults}
			/>
			<Composition
				id="Dynamic"
				component={Dynamic}
				width={320}
				height={180}
				fps={30}
				durationInFrames={30}
				defaultProps={{seconds: 1, width: 320}}
				calculateMetadata={calculateDynamicMetadata}
			/>
			<Composition id="Shapes" component={Shapes} width={320} height={240} fps={30} durationInFrames={30} />
		</>
	);
};
