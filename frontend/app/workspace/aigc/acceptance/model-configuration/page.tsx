import { notFound } from "next/navigation";
import { ModelConfigurationControlledEditor } from "./controlled-editor";

export default function ModelConfigurationAcceptancePage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <ModelConfigurationControlledEditor />;
}
