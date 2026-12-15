import Link from "next/link";
import { PowerOff } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Shown in place of a page whose module is switched off in lib/modules.ts */
export function ModuleOff({ name, home }: { name: string; home: string }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-24 gap-3">
      <div className="size-12 rounded-full bg-muted flex items-center justify-center">
        <PowerOff className="size-5 text-muted-foreground" />
      </div>
      <h1 className="text-lg font-semibold">{name} is turned off</h1>
      <p className="text-sm text-muted-foreground max-w-sm">
        This section isn&apos;t available right now. Nothing has been deleted; it will come back when it is turned on again.
      </p>
      <Button asChild variant="outline" size="sm" className="mt-2">
        <Link href={home}>Go to home</Link>
      </Button>
    </div>
  );
}
