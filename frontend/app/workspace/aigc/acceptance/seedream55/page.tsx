import { notFound } from "next/navigation";
import { Seedream55ControlledEditor } from "./controlled-editor";

export default function Seedream55AcceptancePage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <Seedream55ControlledEditor />;
}
