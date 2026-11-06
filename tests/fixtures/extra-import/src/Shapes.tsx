import React from 'react';
import {AbsoluteFill} from 'remotion';
import {Circle} from '@remotion/shapes';

export const Shapes: React.FC = () => {
	return (
		<AbsoluteFill style={{backgroundColor: '#ffffff', justifyContent: 'center', alignItems: 'center'}}>
			<Circle radius={80} fill="#ff00ff" />
		</AbsoluteFill>
	);
};
