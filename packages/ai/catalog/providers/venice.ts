import { defineProvider } from "../define.ts";

// Dynamic catalog discovered at runtime from Venice (https://api.venice.ai/api/v1).
export default defineProvider({
	id: "venice",
	models: () => [],
});
