import { SunMoon } from "lucide-react"
import { useTheme } from "./theme-provider"
export function Appearance() {
  const { theme, setTheme } = useTheme()
  return (
    <label className="appearance">
      <SunMoon size={16} aria-hidden="true" />
      <select
        aria-label="外观"
        value={theme}
        onChange={(event) => {
          const value = event.target.value
          if (value === "system" || value === "light" || value === "dark")
            setTheme(value)
        }}
      >
        <option value="system">跟随系统</option>
        <option value="light">浅色外观</option>
        <option value="dark">深色外观</option>
      </select>
    </label>
  )
}
