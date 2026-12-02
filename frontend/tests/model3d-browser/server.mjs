import { build, createServer } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const config = {
  root,
  configFile: false,
  resolve: { alias: { "@": root } },
  esbuild: { jsx: "automatic" },
  server: { host: "127.0.0.1", port: 4179, strictPort: true },
  optimizeDeps: { include: ["react", "react-dom/client", "three", "@radix-ui/react-dialog", "lucide-react"] }
};
if (process.argv.includes("--build")) {
  await build({
    ...config,
    build: {
      outDir: "/tmp/model3d-viewer-build",
      emptyOutDir: false,
      rollupOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) }
    }
  });
} else {
  const server = await createServer(config);
  await server.listen();
  console.log("Isolated viewer harness: http://127.0.0.1:4179/tests/model3d-browser/");
}
