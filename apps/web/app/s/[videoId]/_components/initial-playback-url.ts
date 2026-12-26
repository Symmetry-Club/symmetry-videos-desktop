// A promise handed over by a server component is only thenable: calling
// .catch() on it returns undefined instead of the value, so it is awaited here.
export async function resolveServerPromise<T>(
	promise: PromiseLike<T | null> | undefined,
) {
	try {
		return await promise;
	} catch {
		return null;
	}
}

export const resolveInitialPlaybackUrl = (
	url: PromiseLike<string | null> | undefined,
) => resolveServerPromise(url);
