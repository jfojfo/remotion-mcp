import React from 'react';
import {AbsoluteFill, CalculateMetadataFunction} from 'remotion';

export type DynamicProps = {seconds: number; width: number};

export const calculateDynamicMetadata: CalculateMetadataFunction<DynamicProps> = ({
	props,
}) => {
	return {
		durationInFrames: Math.max(1, Math.round(props.seconds * 30)),
		width: props.width,
	};
};

export const Dynamic: React.FC<DynamicProps> = () => {
	return <AbsoluteFill style={{backgroundColor: '#123456'}} />;
};
