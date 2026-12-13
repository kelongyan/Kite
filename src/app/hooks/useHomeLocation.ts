import { useEffect, useState } from "react";
import { homeDir } from "@tauri-apps/api/path";

export function useHomeLocation() {
  const [home, setHome] = useState<string | null>(null);
  const [homeResolved, setHomeResolved] = useState(false);

  useEffect(() => {
    homeDir()
      .then((p) => setHome(p.replace(/\\/g, "/")))
      .catch(() => setHome(null))
      .finally(() => setHomeResolved(true));
  }, []);

  return { home, homeResolved };
}
