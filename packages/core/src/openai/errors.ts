export interface OpenAIErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

export function openAIError(
  message: string,
  type: string,
  code: string | null = null,
  param: string | null = null,
): OpenAIErrorBody {
  return {
    error: { message, type, param, code },
  };
}

export const HTTP = {
  badRequest: (message: string) => ({
    status: 400,
    body: openAIError(message, "invalid_request_error"),
  }),
  unauthorized: (message: string, code: string | null = "invalid_api_key") => ({
    status: 401,
    body: openAIError(message, "invalid_request_error", code),
  }),
  notFound: (message: string) => ({
    status: 404,
    body: openAIError(message, "invalid_request_error"),
  }),
  payloadTooLarge: (message: string) => ({
    status: 413,
    body: openAIError(message, "invalid_request_error"),
  }),
  apiError: (message: string) => ({ status: 502, body: openAIError(message, "api_error") }),
  serverError: (message: string) => ({ status: 503, body: openAIError(message, "server_error") }),
  timeout: (message: string) => ({ status: 504, body: openAIError(message, "timeout_error") }),
};
