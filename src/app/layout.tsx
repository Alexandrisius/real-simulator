import type { Metadata } from "next";
import "./globals.css";
import Sidebar from "@/components/Sidebar";
import ConfirmHost from "@/components/ConfirmHost";

export const metadata: Metadata = {
  title: "Real Simulator",
  description: "Симулятор социальных ИИ-агентов",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ru">
      <body className="antialiased">
        <div className="flex min-h-screen">
          <Sidebar />
          <main className="min-w-0 flex-1">{children}</main>
        </div>
        <ConfirmHost />
      </body>
    </html>
  );
}
