export function getEditSourceKey(ownerId: string, videoId: string) {
	return `${ownerId}/${videoId}/source/original.mp4`;
}

export function isEditSourceObjectKey(key: string) {
	return key.split("/")[2] === "source";
}

export function isEditSourceKey({
	ownerId,
	videoId,
	rawFileKey,
}: {
	ownerId: string;
	videoId: string;
	rawFileKey: string | null | undefined;
}) {
	return rawFileKey === getEditSourceKey(ownerId, videoId);
}

const EDIT_INSERT_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isEditInsertId(value: string) {
	return EDIT_INSERT_ID.test(value);
}

export function getEditInsertPrefix(ownerId: string, videoId: string) {
	return `${ownerId}/${videoId}/source/insert-`;
}

export function getEditInsertKey(
	ownerId: string,
	videoId: string,
	insertId: string,
) {
	if (!isEditInsertId(insertId)) throw new Error("Invalid inserted video id");
	return `${getEditInsertPrefix(ownerId, videoId)}${insertId}.mp4`;
}
