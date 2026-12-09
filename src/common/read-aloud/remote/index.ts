import { ReadAloudGranularity, ReadAloudSegment, ReadAloudTimestamp } from '../../types';
import { ErrorState } from '../controller';
import { Tier } from '../voice';

export type { ReadAloudTimestamp };

export type RemoteVoiceConfig = {
	id: string;
	label: string;
	tier: Tier;
	locale: string;
	creditsPerMinute: number;
	segmentGranularity: ReadAloudGranularity;
	sentenceDelay?: number;
	cacheVersion: number;
};

export type TierCredits = {
	standardCreditsRemaining: number | null;
	premiumCreditsRemaining: number | null;
};

export type VoicesResponse = Record<string, VoicesResponseTier[]>;

type VoicesResponseLocaleConfig = {
	default: string[];
	other?: string[];
};

type VoicesResponseTier = {
	creditsPerMinute: number;
	segmentGranularity: ReadAloudGranularity;
	sentenceDelay?: number;
	cacheVersion: number;
	voices: Record<string, { label: string }>;
	locales: Record<string, VoicesResponseLocaleConfig | string[]>;
};

export type RemoteInterface = {
	getVoices(): Promise<{
		error?: ErrorState;
		voices?: VoicesResponse;
		devMode: boolean;
		resumePremium: boolean;
	} & TierCredits>;

	// resumePremium is absent if the request failed
	getCreditsRemaining(): Promise<TierCredits & { resumePremium?: boolean }>;

	getAudio(segment: ReadAloudSegment | 'sample', voice: RemoteVoiceConfig): Promise<{
		audio: Blob | null;
		timestamps?: ReadAloudTimestamp[];
		error?: ErrorState;
		noStore?: boolean;
	}>;

	resetCredits(): Promise<TierCredits>;

	// Whether the user switched away from Premium after running out of Premium time
	getSwitchedFromPremium(): boolean;

	setSwitchedFromPremium(value: boolean): void;
};
