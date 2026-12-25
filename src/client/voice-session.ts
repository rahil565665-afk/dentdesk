/** Pure decision used by the voice transport's disconnect callback. */
export function shouldReportUnexpectedDisconnect(
  intentionalEnd: boolean,
  requestAborted: boolean,
  sessionFailed: boolean,
): boolean {
  return !intentionalEnd && !requestAborted && !sessionFailed;
}
