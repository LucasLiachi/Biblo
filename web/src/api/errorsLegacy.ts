export class ApiError extends Error {
  constructor(public status: number, message: string, public detail?: unknown) {
    super(message);
  }
}

export class ConflictError extends ApiError {
  constructor(public theirs: string, public theirsEtag: string) {
    super(409, "O arquivo foi modificado fora do Biblo.");
  }
}
