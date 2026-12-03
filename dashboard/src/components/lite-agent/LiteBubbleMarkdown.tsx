"use client";

import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { CHAT_MARKDOWN_COMPONENTS } from "@/components/hivra/chat/AgentMarkdown";
import styles from "./LiteAgentApp.module.css";

const REMARK_PLUGINS = [remarkGfm];

export const LiteBubbleMarkdown = memo(function LiteBubbleMarkdown({ text }: { text: string }) {
  return (
    <div className={styles.bubbleMarkdown}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={CHAT_MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
