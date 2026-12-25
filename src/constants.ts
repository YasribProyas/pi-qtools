/** Model ids and limits for the endpoints that are not chat. Imports nothing. */

/** Verified on this plan via the native multimodal-generation endpoint. */
export const IMAGE_MODELS = ["wan2.7-image", "wan2.7-image-pro", "qwen-image-3.0-pro"];

export interface VideoModel {
	id: string;
	/** `input.media[].type` for a supplied image; undefined when the model takes none. */
	media?: "first_frame" | "reference_image";
	needsImage: boolean;
	note: string;
	/** "measured" was exercised end to end on the plan; "documented" follows Alibaba's docs. */
	basis: "measured" | "documented";
}

export const VIDEO_MODEL_INFO: readonly VideoModel[] = [
	{ id: "happyhorse-1.1-t2v", needsImage: false, note: "text only", basis: "measured" },
	{ id: "happyhorse-1.1-i2v", media: "first_frame", needsImage: true, note: "image becomes the first frame", basis: "measured" },
	{ id: "happyhorse-1.1-r2v", media: "reference_image", needsImage: true, note: "image is a reference", basis: "measured" },
	{ id: "wan3.0-video", media: "reference_image", needsImage: false, note: "text, or text plus a reference image", basis: "documented" },
];
export const VIDEO_MODELS = VIDEO_MODEL_INFO.map((m) => m.id);
export const VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"];
export const VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4"];
export const VIDEO_DURATION = { min: 3, max: 15, default: 5 };

export const SPEECH_MODEL = "qwen-audio-3.0-tts-plus";
/**
 * One of this model's two main voices. Alibaba's Token Plan page suggests longanhuan_v3.6, but its
 * voice list gives that to the flash model only and says voices cannot be shared between models.
 */
export const SPEECH_VOICE = "longanlingxin";
export const SPEECH_FORMATS = ["mp3", "wav"];

export const DECISION_MODEL = "decision-model";
/** Per request. The image limit is really per question, but here every question sees every image. */
export const DECISION_LIMITS = { questions: 16, images: 4, options: { min: 2, max: 255 } };
