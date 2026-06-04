import { useMutation } from "@tanstack/react-query";
import { api, type SqlValidation } from "@shared/routes";
import type { ProvenanceInfo } from "@shared/schema";

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sql?: string;
  data?: any[];
  error?: string;
  validation?: SqlValidation;
  provenance?: ProvenanceInfo | null;
  timestamp: Date;
};

interface ChatOptions {
  message: string;
  datasetId?: number;
}

export function useChat() {
  return useMutation({
    mutationFn: async (options: ChatOptions) => {
      const { message, datasetId } = options;
      const input = api.chat.sql.input.parse({ message, datasetId });

      const res = await fetch(api.chat.sql.path, {
        method: api.chat.sql.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 500) {
           const errorData = api.chat.sql.responses[500].parse(await res.json());
           throw new Error(errorData.message);
        }
        throw new Error("Failed to send message");
      }

      return api.chat.sql.responses[200].parse(await res.json());
    },
  });
}
