import { useState, useEffect, useRef, useCallback } from "react";

const API = "http://localhost:8000";

const STATUS_META = {
  pending:            { label: "Pending",          color: "#f59e0b", bg: "rgba(245,158,11,0.12)"  },
  in_review:          { label: "In Review",         color: "#3b82f6", bg: "rgba(59,130,246,0.12)"  },
  approved:           { label: "Approved",          color: "#22c55e", bg: "rgba(34,197,94,0.12)"   },
  changes_requested:  { label: "Changes Requested", color: "#f97316", bg: "rgba(249,115,22,0.12)"  },
  rejected:           { label: "Rejected",          color: "#ef4444", bg: "rgba(239,68,68,0.12)"   },
  deleted:            { label: "Deleted",           color: "#64748b", bg: "rgba(100,116,139,0.12)" },
};

const VERDICT_META = {
  "COMPLIANT":        { color: "#22c55e", bg: "rgba(34,197,94,0.08)",  icon: "✓" },
  "VIOLATIONS FOUND": { color: "#ef4444", bg: "rgba(239,68,68,0.08)",  icon: "✗" },
};

function timeAgo(iso) {
  if (!iso) return "";
  const secs = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (secs < 60)   return "just now";
  if (secs < 3600) return `${Math.floor(secs/60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs/3600)}h ago`;
  return `${Math.floor(secs/86400)}d ago`;
}

function initials(name, email) {
  const src = name || email || "?";
  return src.slice(0, 2).toUpperCase();
}

function avatarColor(str) {
  const colors = ["#1d4ed8","#7c3aed","#0891b2","#059669","#d97706","#dc2626","#db2777"];
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % colors.length;
  return colors[h];
}

export default function App() {
  const [tickets, setTickets]             = useState([]);
  const [selectedId, setSelectedId]       = useState(null);
  const [ticket, setTicket]               = useState(null);
  const [sidebarView, setSidebarView]     = useState("queue"); // "queue" | "history" | "deleted"
  const [filterStatus, setFilterStatus]   = useState("all");
  const [isLoadingList, setIsLoadingList] = useState(true);
  const [isLoadingTicket, setIsLoadingTicket] = useState(false);
  const [scanPending, setScanPending]     = useState(false);
  const [isRephrasing, setIsRephrasing]   = useState(false);
  const [isSending, setIsSending]         = useState(false);
  const [extractPending, setExtractPending] = useState(false);
  const [replyText, setReplyText]         = useState("");
  const [sendStatus, setSendStatus]       = useState("");
  const [emailStatus, setEmailStatus]     = useState(null);
  const [showNewTicket, setShowNewTicket] = useState(false);
  const [newTicket, setNewTicket]         = useState({ from_email:"", from_name:"", subject:"", body:"" });
  const [isCreating, setIsCreating]       = useState(false);
  const [search, setSearch]               = useState("");
  const [actionModal, setActionModal]     = useState(null); // {status,label,color,icon}
  const [actionReplyText, setActionReplyText] = useState("");
  const [isConfirming, setIsConfirming]   = useState(false);
  const [showSettings, setShowSettings]   = useState(false);
  const [settingsTab, setSettingsTab]     = useState("general");
  const [themeMode, setThemeMode]         = useState(() => localStorage.getItem("theme") || "dark");

  const toggleTheme = () => {
    const next = themeMode === "dark" ? "light" : "dark";
    setThemeMode(next);
    localStorage.setItem("theme", next);
  };
  const [appSettings, setAppSettings]     = useState({ is_finra_regulated: "true", disabled_sources: "[]" });
  const [ruleSets, setRuleSets]           = useState([]);
  const [isUploadingPdf, setIsUploadingPdf] = useState(false);
  const pollRef = useRef(null);

  // ── Fetch ticket list ──────────────────────────────────────────────────────
  const fetchTickets = useCallback(async (silent = false) => {
    if (!silent) setIsLoadingList(true);
    try {
      // Use sidebarView as the primary filter; sub-filter within queue/history
      let statusParam;
      if (sidebarView === "queue") {
        statusParam = filterStatus === "all" ? "queue" : filterStatus;
      } else if (sidebarView === "history") {
        statusParam = filterStatus === "all" ? "history" : filterStatus;
      } else {
        statusParam = "deleted";
      }
      const res = await fetch(`${API}/tickets?status=${statusParam}`);
      const data = await res.json();
      setTickets(data.tickets || []);
    } catch {}
    setIsLoadingList(false);
  }, [sidebarView, filterStatus]);

  useEffect(() => { fetchTickets(); }, [fetchTickets]);

  // Poll every 30s for new tickets
  useEffect(() => {
    pollRef.current = setInterval(() => fetchTickets(true), 30_000);
    return () => clearInterval(pollRef.current);
  }, [fetchTickets]);

  // Fetch email config once
  useEffect(() => {
    fetch(`${API}/email/status`).then(r => r.json()).then(setEmailStatus).catch(() => {});
  }, []);

  // Fetch settings and rules
  const fetchSettings = async () => {
    const s = await fetch(`${API}/settings`).then(r => r.json()).catch(() => ({}));
    setAppSettings(s);
  };
  const fetchRuleSets = async () => {
    const d = await fetch(`${API}/rules`).then(r => r.json()).catch(() => ({ rules: [] }));
    setRuleSets(d.rules || []);
  };
  useEffect(() => { fetchSettings(); fetchRuleSets(); }, []);

  // ── Open a ticket ──────────────────────────────────────────────────────────
  const openTicket = async (id) => {
    setSelectedId(id);
    setTicket(null);
    setReplyText("");
    setSendStatus("");
    setIsLoadingTicket(true);

    // Mark in_review only for active queue tickets
    if (sidebarView === "queue") {
      await fetch(`${API}/tickets/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "in_review" }),
      }).catch(() => {});
    }

    const res  = await fetch(`${API}/tickets/${id}`);
    const data = await res.json();
    const t    = data.ticket;
    setTicket(t);
    setIsLoadingTicket(false);

    // Case 1: not yet scanned at all → run full scan
    if (!t.compliance_verdict) {
      setScanPending(true);
      await fetch(`${API}/tickets/${id}/analyze`, { method: "POST" }).catch(() => {});
      const interval = setInterval(async () => {
        const r2 = await fetch(`${API}/tickets/${id}`);
        const d2 = await r2.json();
        if (d2.ticket.compliance_verdict) {
          setTicket(d2.ticket);
          buildReplyText(d2.ticket);
          setScanPending(false);
          clearInterval(interval);
          fetchTickets(true);
        }
      }, 2000);

    // Case 2: scanned before extraction feature existed → full re-scan so violations match analysis
    } else if (t.compliance_verdict === "VIOLATIONS FOUND" && !t.violations_json) {
      setExtractPending(true);
      await fetch(`${API}/tickets/${id}/extract-violations`, { method: "POST" }).catch(() => {});
      const interval = setInterval(async () => {
        const r2 = await fetch(`${API}/tickets/${id}`);
        const d2 = await r2.json();
        // Wait for the re-scan to finish (verdict comes back)
        if (d2.ticket.compliance_verdict) {
          setTicket(d2.ticket);
          buildReplyText(d2.ticket);
          setExtractPending(false);
          clearInterval(interval);
          fetchTickets(true);
        }
      }, 2000);

    // Case 3: fully scanned and extracted
    } else {
      buildReplyText(t);
    }

    fetchTickets(true);
  };

  const buildReplyText = (t) => {
    const name = t.from_name || t.from_email || "there";
    const verdict = t.compliance_verdict || "PENDING";
    const isViolation = verdict === "VIOLATIONS FOUND";

    let text = `Hi ${name},\n\nThank you for submitting your communication for FINRA compliance review.\n\n`;
    text += `VERDICT: ${verdict}\n\n`;

    if (isViolation && t.compliance_analysis) {
      // Pull just the SUMMARY paragraph and each violation's rule + suggestion
      const analysis = t.compliance_analysis;

      // Extract individual violations for a concise list
      const violationBlocks = [];
      const violRe = /VIOLATION\s*#\d+[\s\S]*?(?=VIOLATION\s*#\d+|SUMMARY|$)/gi;
      let m;
      while ((m = violRe.exec(analysis)) !== null) {
        const block = m[0];
        const ruleMatch   = block.match(/RULE:\s*(.+)/i);
        const suggMatch   = block.match(/SUGGESTION:\s*(.+)/i);
        if (ruleMatch) {
          violationBlocks.push(
            `• ${ruleMatch[1].trim()}` +
            (suggMatch ? `\n  Suggestion: ${suggMatch[1].trim()}` : "")
          );
        }
      }

      if (violationBlocks.length) {
        text += "Issues requiring revision:\n\n" + violationBlocks.join("\n\n") + "\n\n";
      }

      // Append the SUMMARY paragraph
      const summaryMatch = analysis.match(/SUMMARY\s*\n([\s\S]*)/i);
      if (summaryMatch) {
        text += summaryMatch[1].trim() + "\n\n";
      }
    } else if (!isViolation) {
      text += "Your communication has been reviewed and found to be compliant with applicable FINRA rules. You are cleared to send this communication.\n\n";
    }

    if (isViolation && t.suggested_rewrite) {
      text += "SUGGESTED COMPLIANT VERSION:\n";
      text += "─".repeat(40) + "\n";
      text += t.suggested_rewrite + "\n";
      text += "─".repeat(40) + "\n\n";
    }

    text += "Best,\nCompliance Team";
    setReplyText(text);
  };

  // ── Delete ticket ──────────────────────────────────────────────────────────
  const deleteTicket = async () => {
    if (!ticket) return;
    await fetch(`${API}/tickets/${ticket.id}`, { method: "DELETE" }).catch(() => {});
    setSelectedId(null);
    setTicket(null);
    fetchTickets();
  };

  const restoreTicket = async () => {
    if (!ticket) return;
    await fetch(`${API}/tickets/${ticket.id}/restore`, { method: "POST" }).catch(() => {});
    setSelectedId(null);
    setTicket(null);
    fetchTickets();
  };

  const rescanTicket = async () => {
    if (!ticket) return;
    setScanPending(true);
    setTicket(t => ({ ...t, compliance_verdict: null, compliance_analysis: null, violations_json: null }));
    await fetch(`${API}/tickets/${ticket.id}/analyze`, { method: "POST" }).catch(() => {});
    const interval = setInterval(async () => {
      const r = await fetch(`${API}/tickets/${ticket.id}`);
      const d = await r.json();
      if (d.ticket.compliance_verdict) {
        setTicket(d.ticket);
        buildReplyText(d.ticket);
        setScanPending(false);
        clearInterval(interval);
        fetchTickets(true);
      }
    }, 2000);
  };

  // ── Action modal (Approve / Request Changes / Reject) ─────────────────────
  const ACTION_META = {
    approved:           { label: "Approve",          color: "#22c55e", icon: "✓" },
    changes_requested:  { label: "Request Changes",  color: "#f97316", icon: "↺" },
    rejected:           { label: "Reject",           color: "#ef4444", icon: "✗" },
  };

  const openActionModal = (status) => {
    if (!ticket) return;
    const name = ticket.from_name || ticket.from_email || "there";
    let text = `Hi ${name},\n\nThank you for submitting your communication for FINRA compliance review.\n\n`;

    const buildViolationList = (analysis) => {
      if (!analysis) return "";
      const blocks = [];
      const violRe = /VIOLATION\s*#\d+[\s\S]*?(?=VIOLATION\s*#\d+|SUMMARY|$)/gi;
      let m;
      while ((m = violRe.exec(analysis)) !== null) {
        const block = m[0];
        const ruleMatch = block.match(/RULE:\s*(.+)/i);
        const suggMatch = block.match(/SUGGESTION:\s*(.+)/i);
        if (ruleMatch) {
          blocks.push(
            `• ${ruleMatch[1].trim()}` +
            (suggMatch ? `\n  Suggestion: ${suggMatch[1].trim()}` : "")
          );
        }
      }
      const summaryMatch = analysis.match(/SUMMARY\s*\n([\s\S]*)/i);
      const summary = summaryMatch ? "\n" + summaryMatch[1].trim() : "";
      return (blocks.length ? blocks.join("\n\n") + "\n" : "") + summary;
    };

    if (status === "approved") {
      text += `VERDICT: APPROVED ✓\n\nYour communication has been reviewed and approved. You are cleared to send this communication to clients.\n\n`;
    } else if (status === "changes_requested") {
      text += `VERDICT: CHANGES REQUIRED\n\nThe following issues must be addressed before this communication can be approved:\n\n`;
      const list = buildViolationList(ticket.compliance_analysis);
      if (list) text += list + "\n\n";
      if (ticket.suggested_rewrite) {
        text += `SUGGESTED COMPLIANT VERSION:\n${"─".repeat(40)}\n${ticket.suggested_rewrite}\n${"─".repeat(40)}\n\n`;
      }
      text += `Please revise and resubmit for compliance review before sending.\n\n`;
    } else if (status === "rejected") {
      text += `VERDICT: REJECTED ✗\n\nThis communication has been reviewed and cannot be approved. Do not send this communication to clients.\n\n`;
      const list = buildViolationList(ticket.compliance_analysis);
      if (list) text += list + "\n\n";
    }

    text += `Best,\nCompliance Team`;
    setActionReplyText(text);
    setActionModal(ACTION_META[status] ? { status, ...ACTION_META[status] } : null);
  };

  const confirmAction = async (sendEmail) => {
    if (!actionModal || !ticket) return;
    setIsConfirming(true);

    // Update status
    const res = await fetch(`${API}/tickets/${ticket.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: actionModal.status }),
    }).catch(() => null);

    // Send reply if SMTP is live and user opted in
    if (sendEmail && emailStatus?.smtp_configured && actionReplyText.trim()) {
      await fetch(`${API}/tickets/${ticket.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reply_text: actionReplyText }),
      }).catch(() => null);
    }

    const t2 = await fetch(`${API}/tickets/${ticket.id}`).then(r => r.json()).catch(() => null);
    if (t2?.ticket) setTicket(t2.ticket);
    fetchTickets(true);
    setActionModal(null);
    setIsConfirming(false);
  };

  // ── Use manually edited body in the reply draft ────────────────────────────
  const useEditedBodyInReply = (editedBody) => {
    if (!ticket) return;
    // Rebuild the reply with the edited email body as the corrected version
    buildReplyText({ ...ticket, suggested_rewrite: editedBody });
  };

  // ── Suggest rewrite ────────────────────────────────────────────────────────
  const suggestRewrite = async () => {
    if (!ticket || isRephrasing) return;
    setIsRephrasing(true);
    try {
      const res  = await fetch(`${API}/tickets/${ticket.id}/rephrase`, { method: "POST" });
      const data = await res.json();
      setTicket(prev => ({ ...prev, suggested_rewrite: data.rewritten_email }));
      buildReplyText({ ...ticket, suggested_rewrite: data.rewritten_email });
    } catch {}
    setIsRephrasing(false);
  };

  // ── Send reply ─────────────────────────────────────────────────────────────
  const sendReply = async () => {
    if (!ticket || !replyText.trim() || isSending) return;
    setIsSending(true);
    setSendStatus("");
    try {
      const res  = await fetch(`${API}/tickets/${ticket.id}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reply_text: replyText }),
      });
      if (res.ok) {
        setSendStatus("✓ Reply sent successfully");
        const t2 = await fetch(`${API}/tickets/${ticket.id}`).then(r => r.json());
        setTicket(t2.ticket);
      } else {
        const err = await res.json();
        setSendStatus(`✗ ${err.detail}`);
      }
    } catch {
      setSendStatus("✗ Could not reach server");
    }
    setIsSending(false);
  };

  // ── Settings helpers ───────────────────────────────────────────────────────
  const saveSetting = async (key, value) => {
    await fetch(`${API}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: value }),
    }).catch(() => {});
    fetchSettings();
    fetchRuleSets();
  };

  const toggleSource = async (source, currentlyEnabled) => {
    const disabled = JSON.parse(appSettings.disabled_sources || "[]");
    const next = currentlyEnabled
      ? [...disabled, source]
      : disabled.filter(s => s !== source);
    await saveSetting("disabled_sources", next);
  };

  const deleteRuleSet = async (source) => {
    await fetch(`${API}/rules/${encodeURIComponent(source)}`, { method: "DELETE" }).catch(() => {});
    fetchRuleSets();
  };

  const uploadRulePdf = async (file) => {
    setIsUploadingPdf(true);
    const form = new FormData();
    form.append("file", file);
    await fetch(`${API}/ingest/pdf`, { method: "POST", body: form }).catch(() => {});
    setIsUploadingPdf(false);
    fetchRuleSets();
  };

  // ── Manual email poll ──────────────────────────────────────────────────────
  const pollNow = async () => {
    await fetch(`${API}/email/poll`, { method: "POST" }).catch(() => {});
    fetchTickets();
  };

  // ── Create ticket manually ─────────────────────────────────────────────────
  const createTicket = async () => {
    if (!newTicket.from_email || !newTicket.subject || !newTicket.body) return;
    setIsCreating(true);
    try {
      const res  = await fetch(`${API}/tickets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newTicket),
      });
      const data = await res.json();
      setShowNewTicket(false);
      setNewTicket({ from_email:"", from_name:"", subject:"", body:"" });
      fetchTickets();
      openTicket(data.ticket.id);
    } catch {}
    setIsCreating(false);
  };

  // ── Filtered + searched tickets ────────────────────────────────────────────
  const visible = tickets.filter(t => {
    if (!search) return true;
    const q = search.toLowerCase();
    return (
      (t.from_email || "").toLowerCase().includes(q) ||
      (t.from_name  || "").toLowerCase().includes(q) ||
      (t.subject    || "").toLowerCase().includes(q)
    );
  });

  const counts = tickets.reduce((acc, t) => {
    acc[t.status] = (acc[t.status] || 0) + 1;
    return acc;
  }, {});

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div data-theme={themeMode} style={{ display:"flex", flexDirection:"column", height:"100vh", background:"var(--bg-app)", color:"var(--text-secondary)", fontFamily:"'Inter','Segoe UI',system-ui,sans-serif" }}>

      {/* ── Top bar ─────────────────────────────────────────────────────── */}
      <header style={{ height:52, background:"var(--bg-panel)", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", padding:"0 20px", gap:12, flexShrink:0 }}>
        <div style={{ width:30, height:30, borderRadius:7, background:"linear-gradient(135deg,#1d4ed8,#7c3aed)", display:"flex", alignItems:"center", justifyContent:"center", fontSize:14 }}>⚖</div>
        <div style={{ fontSize:14, fontWeight:700, color:"var(--text-primary)", letterSpacing:"0.02em" }}>Loreley Compliance Sentinel</div>
        <div style={{ fontSize:11, color:"var(--text-faint2)", marginLeft:4 }}>Communications Review</div>
        <div style={{ flex:1 }}/>
        {emailStatus && (
          <div style={{ display:"flex", gap:14, alignItems:"center" }}>
            <StatusDot ok={emailStatus.imap_configured} label={emailStatus.imap_configured ? `IMAP: ${emailStatus.imap_user}` : "IMAP: not configured"} />
            <StatusDot ok={emailStatus.smtp_configured} label={emailStatus.smtp_configured ? "SMTP: ready" : "SMTP: not configured"} />
            {emailStatus.imap_configured && (
              <button onClick={pollNow} style={topBtnStyle}>Poll Inbox</button>
            )}
          </div>
        )}
        <button
          onClick={toggleTheme}
          style={{ background:"transparent", border:"1px solid var(--border)", borderRadius:7, color:"var(--text-faint)", cursor:"pointer", fontSize:14, padding:"4px 9px", lineHeight:1 }}
          title={themeMode === "dark" ? "Switch to light mode" : "Switch to dark mode"}
        >{themeMode === "dark" ? "☀" : "🌙"}</button>
        <button
          onClick={() => { setShowSettings(true); fetchRuleSets(); }}
          style={{ background:"transparent", border:"1px solid var(--border)", borderRadius:7, color:"var(--text-faint)", cursor:"pointer", fontSize:15, padding:"4px 9px", lineHeight:1, marginLeft:4 }}
          title="Settings"
        >⚙</button>
      </header>

      <div style={{ display:"flex", flex:1, overflow:"hidden" }}>

        {/* ── Sidebar ─────────────────────────────────────────────────────── */}
        <aside style={{ width:280, borderRight:"1px solid var(--border)", display:"flex", flexDirection:"column", background:"var(--bg-sidebar)", flexShrink:0 }}>

          {/* View tabs: Queue / History / Deleted */}
          <div style={{ display:"flex", borderBottom:"1px solid var(--border)", flexShrink:0 }}>
            {[
              { id:"queue",   label:"Queue",   icon:"📥" },
              { id:"history", label:"History", icon:"📋" },
              { id:"deleted", label:"Deleted", icon:"🗑" },
            ].map(v => (
              <button
                key={v.id}
                onClick={() => { setSidebarView(v.id); setFilterStatus("all"); setSelectedId(null); setTicket(null); }}
                style={{
                  flex:1, padding:"10px 4px", border:"none", cursor:"pointer",
                  background:"transparent", fontFamily:"inherit", fontSize:11, fontWeight:600,
                  color: sidebarView===v.id ? "#60a5fa" : "var(--text-faint)",
                  borderBottom: sidebarView===v.id ? "2px solid #3b82f6" : "2px solid transparent",
                  transition:"color 0.15s",
                }}
              >{v.icon} {v.label}</button>
            ))}
          </div>

          {/* Search */}
          <div style={{ padding:"10px 12px", borderBottom:"1px solid var(--border)" }}>
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search tickets…"
              style={{ width:"100%", background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:7, padding:"6px 10px", color:"var(--text-secondary)", fontSize:12, fontFamily:"inherit", outline:"none", boxSizing:"border-box" }}
              onFocus={e => e.target.style.borderColor="#3b82f6"}
              onBlur={e => e.target.style.borderColor="var(--border)"}
            />
          </div>

          {/* Sub-filters (Queue and History only) */}
          {sidebarView !== "deleted" && (
            <div style={{ padding:"6px 10px", borderBottom:"1px solid var(--border)", display:"flex", flexWrap:"wrap", gap:4 }}>
              {(sidebarView === "queue"
                ? [["all","All"], ["pending","Pending"], ["in_review","In Review"]]
                : [["all","All"], ["approved","Approved"], ["changes_requested","Changes"], ["rejected","Rejected"]]
              ).map(([val, lab]) => (
                <button key={val} onClick={() => setFilterStatus(val)} style={{
                  padding:"3px 8px", borderRadius:5, border:"none", cursor:"pointer",
                  fontSize:11, fontFamily:"inherit", fontWeight:500,
                  background: filterStatus===val ? "var(--bg-selected)" : "transparent",
                  color: filterStatus===val ? "#60a5fa" : "var(--text-faint)",
                }}>
                  {lab}{val!=="all" && counts[val] ? ` (${counts[val]})` : ""}
                </button>
              ))}
            </div>
          )}

          {/* Ticket list */}
          <div style={{ flex:1, overflowY:"auto" }}>
            {isLoadingList ? (
              <div style={{ padding:20, color:"var(--text-faint2)", fontSize:12, textAlign:"center" }}>Loading…</div>
            ) : visible.length === 0 ? (
              <div style={{ padding:24, color:"var(--text-faint2)", fontSize:12, textAlign:"center", lineHeight:1.7 }}>
                {sidebarView === "deleted" ? "No deleted tickets." :
                 sidebarView === "history" ? "No resolved tickets yet." :
                 emailStatus?.imap_configured ? "Waiting for emails…" : "No active tickets."}
              </div>
            ) : visible.map(t => (
              <TicketRow
                key={t.id}
                ticket={t}
                selected={selectedId===t.id}
                onClick={() => openTicket(t.id)}
              />
            ))}
          </div>

          {/* New ticket button — only on Queue tab */}
          {sidebarView === "queue" && (
            <div style={{ padding:"10px 14px", borderTop:"1px solid var(--border)" }}>
              <button onClick={() => setShowNewTicket(true)} style={{ width:"100%", padding:"8px 0", background:"linear-gradient(135deg,#1d4ed8,#7c3aed)", border:"none", borderRadius:8, color:"#fff", fontSize:12, fontWeight:600, cursor:"pointer", fontFamily:"inherit" }}>
                + New Ticket
              </button>
            </div>
          )}
        </aside>

        {/* ── Main panel ──────────────────────────────────────────────────── */}
        <main style={{ flex:1, overflowY:"auto", display:"flex", flexDirection:"column" }}>
          {!selectedId ? (
            <EmptyState onNew={() => setShowNewTicket(true)} />
          ) : isLoadingTicket ? (
            <div style={{ flex:1, display:"flex", alignItems:"center", justifyContent:"center", color:"var(--text-faint2)", fontSize:13 }}>
              <Spinner /> <span style={{ marginLeft:10 }}>Loading ticket…</span>
            </div>
          ) : ticket ? (
            <TicketDetail
              ticket={ticket}
              scanPending={scanPending}
              extractPending={extractPending}
              isRephrasing={isRephrasing}
              replyText={replyText}
              setReplyText={setReplyText}
              sendStatus={sendStatus}
              isSending={isSending}
              emailConfigured={emailStatus?.smtp_configured}
              isDeleted={sidebarView === "deleted"}
              onAction={openActionModal}
              onSuggestRewrite={suggestRewrite}
              onBuildReply={() => buildReplyText(ticket)}
              onUseEditedBody={useEditedBodyInReply}
              onSendReply={sendReply}
              onDelete={deleteTicket}
              onRestore={restoreTicket}
              onRescan={rescanTicket}
            />
          ) : null}
        </main>
      </div>

      {/* ── Action confirmation modal ────────────────────────────────────── */}
      {actionModal && (
        <ActionModal
          action={actionModal}
          replyText={actionReplyText}
          setReplyText={setActionReplyText}
          toEmail={ticket?.from_email}
          emailConfigured={emailStatus?.smtp_configured}
          isLoading={isConfirming}
          onConfirm={confirmAction}
          onCancel={() => setActionModal(null)}
        />
      )}

      {/* ── New ticket modal ─────────────────────────────────────────────── */}
      {showNewTicket && (
        <Modal title="Submit Email for Review" onClose={() => setShowNewTicket(false)}>
          <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
            <div style={{ display:"flex", gap:10 }}>
              <Field label="From Email *" style={{ flex:1 }}>
                <input value={newTicket.from_email} onChange={e => setNewTicket(p=>({...p,from_email:e.target.value}))} placeholder="officer@firm.com" style={inputStyle} />
              </Field>
              <Field label="From Name" style={{ flex:1 }}>
                <input value={newTicket.from_name} onChange={e => setNewTicket(p=>({...p,from_name:e.target.value}))} placeholder="Jane Smith" style={inputStyle} />
              </Field>
            </div>
            <Field label="Subject *">
              <input value={newTicket.subject} onChange={e => setNewTicket(p=>({...p,subject:e.target.value}))} placeholder="Q2 Investment Opportunities" style={inputStyle} />
            </Field>
            <Field label="Email Body *">
              <textarea
                value={newTicket.body}
                onChange={e => setNewTicket(p=>({...p,body:e.target.value}))}
                placeholder="Paste the full email text here…"
                style={{ ...inputStyle, height:200, resize:"vertical" }}
              />
            </Field>
            <button
              onClick={createTicket}
              disabled={isCreating || !newTicket.from_email || !newTicket.subject || !newTicket.body}
              style={{ ...primaryBtn, opacity:(isCreating||!newTicket.from_email||!newTicket.subject||!newTicket.body)?0.5:1 }}
            >
              {isCreating ? "Submitting…" : "Submit for Review"}
            </button>
          </div>
        </Modal>
      )}

      {/* ── Settings overlay ────────────────────────────────────────────── */}
      {showSettings && (
        <SettingsPage
          tab={settingsTab}
          setTab={setSettingsTab}
          appSettings={appSettings}
          ruleSets={ruleSets}
          isUploadingPdf={isUploadingPdf}
          onSaveSetting={saveSetting}
          onToggleSource={toggleSource}
          onDeleteSource={deleteRuleSet}
          onUploadPdf={uploadRulePdf}
          onClose={() => setShowSettings(false)}
        />
      )}

      <style>{`
        * { box-sizing:border-box; margin:0; padding:0; }

        [data-theme="dark"] {
          --bg-app:             #080d16;
          --bg-sidebar:         #0a1120;
          --bg-panel:           #0d1524;
          --bg-selected:        #1e3a5f;
          --bg-input:           #080d16;
          --border:             #1e2a3a;
          --border-subtle:      #111827;
          --overlay:            rgba(2,6,14,0.85);
          --text-primary:       #f1f5f9;
          --text-secondary:     #cbd5e1;
          --text-secondary-alt: #e2e8f0;
          --text-muted:         #94a3b8;
          --text-faint:         #475569;
          --text-faint2:        #334155;
          --text-disabled:      #64748b;
          --placeholder:        #334155;
        }
        [data-theme="light"] {
          --bg-app:             #f1f5f9;
          --bg-sidebar:         #ffffff;
          --bg-panel:           #f8fafc;
          --bg-selected:        #dbeafe;
          --bg-input:           #ffffff;
          --border:             #d1d5db;
          --border-subtle:      #e5e7eb;
          --overlay:            rgba(241,245,249,0.9);
          --text-primary:       #0f172a;
          --text-secondary:     #334155;
          --text-secondary-alt: #1e293b;
          --text-muted:         #64748b;
          --text-faint:         #6b7280;
          --text-faint2:        #9ca3af;
          --text-disabled:      #94a3b8;
          --placeholder:        #9ca3af;
        }

        ::-webkit-scrollbar { width:5px; }
        ::-webkit-scrollbar-track { background:var(--bg-app); }
        ::-webkit-scrollbar-thumb { background:var(--border); border-radius:3px; }
        ::placeholder { color:var(--placeholder) !important; opacity:1; }

        @keyframes spin { to { transform:rotate(360deg); } }
        @keyframes pulse { 0%,100%{opacity:.3;transform:scale(.85)} 50%{opacity:1;transform:scale(1)} }
        @keyframes slideIn { from { transform:translateX(100%); opacity:0; } to { transform:translateX(0); opacity:1; } }
        @keyframes fadeIn { from { opacity:0; } to { opacity:1; } }
      `}</style>
    </div>
  );
}

// ── SettingsPage ──────────────────────────────────────────────────────────────
const US_STATES = [
  "Alabama","Alaska","Arizona","Arkansas","California","Colorado","Connecticut",
  "Delaware","Florida","Georgia","Hawaii","Idaho","Illinois","Indiana","Iowa",
  "Kansas","Kentucky","Louisiana","Maine","Maryland","Massachusetts","Michigan",
  "Minnesota","Mississippi","Missouri","Montana","Nebraska","Nevada","New Hampshire",
  "New Jersey","New Mexico","New York","North Carolina","North Dakota","Ohio",
  "Oklahoma","Oregon","Pennsylvania","Rhode Island","South Carolina","South Dakota",
  "Tennessee","Texas","Utah","Vermont","Virginia","Washington","West Virginia",
  "Wisconsin","Wyoming",
];

function SettingsPage({ tab, setTab, appSettings, ruleSets, isUploadingPdf, onSaveSetting, onToggleSource, onDeleteSource, onUploadPdf, onClose }) {
  const isFinra = appSettings.is_finra_regulated === "true";
  const fileRef = useRef(null);

  const savedStates = (() => {
    try { return JSON.parse(appSettings.active_states || "[]"); } catch { return []; }
  })();
  const [selectedStates, setSelectedStates] = useState(savedStates);

  const toggleState = (state) => {
    const next = selectedStates.includes(state)
      ? selectedStates.filter(s => s !== state)
      : [...selectedStates, state];
    setSelectedStates(next);
    onSaveSetting("active_states", next);
  };

  const selectAllStates = () => {
    setSelectedStates([...US_STATES]);
    onSaveSetting("active_states", [...US_STATES]);
  };

  const clearAllStates = () => {
    setSelectedStates([]);
    onSaveSetting("active_states", []);
  };

  const overlay = {
    position:"fixed", inset:0, background:"var(--overlay)", zIndex:200,
    display:"flex", alignItems:"center", justifyContent:"center",
    animation:"fadeIn 0.15s ease",
  };
  const panel = {
    width:640, maxHeight:"80vh", background:"var(--bg-panel)", border:"1px solid var(--border)",
    borderRadius:14, display:"flex", flexDirection:"column", overflow:"hidden",
    boxShadow:"0 24px 64px rgba(0,0,0,0.6)",
  };
  const tabBtn = (active) => ({
    flex:1, padding:"11px 0", border:"none", cursor:"pointer",
    background:"transparent", fontFamily:"inherit", fontSize:12, fontWeight:600,
    color: active ? "#60a5fa" : "var(--text-faint)",
    borderBottom: active ? "2px solid #3b82f6" : "2px solid transparent",
  });
  const row = { display:"flex", alignItems:"center", gap:12, padding:"14px 0", borderBottom:"1px solid var(--border-subtle)" };
  const label = { fontSize:13, color:"var(--text-secondary)", fontWeight:500, flex:1 };
  const sublabel = { fontSize:11, color:"var(--text-faint2)", marginTop:2 };

  return (
    <div style={overlay} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={panel}>
        {/* Header */}
        <div style={{ display:"flex", alignItems:"center", padding:"16px 20px", borderBottom:"1px solid var(--border)", flexShrink:0 }}>
          <div style={{ fontSize:15, fontWeight:700, color:"var(--text-primary)" }}>⚙ Settings</div>
          <div style={{ flex:1 }}/>
          <button onClick={onClose} style={{ background:"transparent", border:"none", color:"var(--text-faint)", cursor:"pointer", fontSize:20, lineHeight:1 }}>×</button>
        </div>

        {/* Tabs */}
        <div style={{ display:"flex", borderBottom:"1px solid var(--border)", flexShrink:0 }}>
          <button style={tabBtn(tab==="general")} onClick={() => setTab("general")}>General</button>
          <button style={tabBtn(tab==="rules")} onClick={() => setTab("rules")}>Rules</button>
          <button style={tabBtn(tab==="states")} onClick={() => setTab("states")}>
            States
            {selectedStates.length > 0 && (
              <span style={{ marginLeft:5, fontSize:10, padding:"1px 6px", borderRadius:8, background:"rgba(59,130,246,0.2)", color:"#60a5fa" }}>
                {selectedStates.length}
              </span>
            )}
          </button>
        </div>

        {/* Content */}
        <div style={{ flex:1, overflowY:"auto", padding:"0 20px" }}>

          {/* ── General tab ── */}
          {tab === "general" && (
            <div style={{ paddingTop:4 }}>
              <div style={row}>
                <div style={{ flex:1 }}>
                  <div style={label}>FINRA-Regulated Organization</div>
                  <div style={sublabel}>
                    When enabled, FINRA rule sets are included in compliance checks and the system uses FINRA-specific framing.
                    Turn off if you only use custom rule sets.
                  </div>
                </div>
                <Toggle
                  checked={isFinra}
                  onChange={v => onSaveSetting("is_finra_regulated", v)}
                />
              </div>
            </div>
          )}

          {/* ── Rules tab ── */}
          {tab === "rules" && (
            <div style={{ paddingTop:4 }}>
              {ruleSets.length === 0 ? (
                <div style={{ padding:"32px 0", color:"var(--text-faint2)", fontSize:13, textAlign:"center" }}>No rule sets ingested yet.</div>
              ) : ruleSets.map(rs => (
                <div key={rs.source} style={row}>
                  <input
                    type="checkbox"
                    checked={rs.enabled}
                    disabled={rs.disabled_by_finra_toggle}
                    onChange={() => onToggleSource(rs.source, rs.enabled)}
                    style={{ width:16, height:16, cursor: rs.disabled_by_finra_toggle ? "not-allowed" : "pointer", accentColor:"#3b82f6", flexShrink:0 }}
                  />
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ ...label, display:"flex", alignItems:"center", gap:6 }}>
                      <span style={{ overflow:"hidden", textOverflow:"ellipsis", whiteSpace:"nowrap" }}>{rs.source}</span>
                      {rs.is_finra_source && (
                        <span style={{ fontSize:10, padding:"2px 7px", borderRadius:8, background:"rgba(59,130,246,0.15)", color:"#60a5fa", fontWeight:700, flexShrink:0 }}>FINRA</span>
                      )}
                    </div>
                    <div style={sublabel}>
                      {rs.chunks} chunks
                      {rs.disabled_by_finra_toggle && " · Disabled by FINRA toggle"}
                    </div>
                  </div>
                  <button
                    onClick={() => { if (window.confirm(`Delete "${rs.source}"?`)) onDeleteSource(rs.source); }}
                    style={{ background:"transparent", border:"1px solid var(--border)", borderRadius:6, color:"var(--text-faint)", cursor:"pointer", fontSize:11, padding:"4px 10px", fontFamily:"inherit" }}
                  >Delete</button>
                </div>
              ))}

              {/* Upload */}
              <div style={{ padding:"16px 0" }}>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pdf"
                  style={{ display:"none" }}
                  onChange={e => { if (e.target.files[0]) { onUploadPdf(e.target.files[0]); e.target.value = ""; } }}
                />
                <button
                  onClick={() => fileRef.current?.click()}
                  disabled={isUploadingPdf}
                  style={{ display:"flex", alignItems:"center", gap:8, padding:"9px 18px", background:"linear-gradient(135deg,#1d4ed8,#7c3aed)", border:"none", borderRadius:8, color:"#fff", fontSize:12, fontWeight:600, cursor:"pointer", fontFamily:"inherit", opacity: isUploadingPdf ? 0.6 : 1 }}
                >
                  {isUploadingPdf ? <><Spinner size={12}/> Uploading…</> : "+ Upload Rule PDF"}
                </button>
              </div>
            </div>
          )}

          {/* ── States tab ── */}
          {tab === "states" && (
            <div style={{ paddingTop:12 }}>
              <div style={{ display:"flex", alignItems:"center", marginBottom:14, gap:10 }}>
                <div style={{ flex:1 }}>
                  <div style={{ fontSize:13, color:"var(--text-secondary)", fontWeight:500 }}>Jurisdictions</div>
                  <div style={{ fontSize:11, color:"var(--text-faint2)", marginTop:2 }}>
                    Select the states whose regulations apply to your communications.
                  </div>
                </div>
                <button onClick={selectAllStates} style={{ fontSize:11, padding:"4px 10px", background:"transparent", border:"1px solid var(--border)", borderRadius:6, color:"#60a5fa", cursor:"pointer", fontFamily:"inherit" }}>All</button>
                <button onClick={clearAllStates} style={{ fontSize:11, padding:"4px 10px", background:"transparent", border:"1px solid var(--border)", borderRadius:6, color:"var(--text-faint)", cursor:"pointer", fontFamily:"inherit" }}>None</button>
              </div>

              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:"2px 0" }}>
                {US_STATES.map(state => {
                  const checked = selectedStates.includes(state);
                  return (
                    <label
                      key={state}
                      style={{ display:"flex", alignItems:"center", gap:8, padding:"7px 6px", borderRadius:6, cursor:"pointer", background: checked ? "rgba(59,130,246,0.08)" : "transparent" }}
                      onMouseEnter={e => { if (!checked) e.currentTarget.style.background = "rgba(255,255,255,0.03)"; }}
                      onMouseLeave={e => { e.currentTarget.style.background = checked ? "rgba(59,130,246,0.08)" : "transparent"; }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleState(state)}
                        style={{ width:14, height:14, accentColor:"#3b82f6", cursor:"pointer", flexShrink:0 }}
                      />
                      <span style={{ fontSize:12, color: checked ? "#93c5fd" : "var(--text-muted)", fontWeight: checked ? 500 : 400 }}>
                        {state}
                      </span>
                    </label>
                  );
                })}
              </div>

              {selectedStates.length > 0 && (
                <div style={{ margin:"16px 0 8px", padding:"10px 14px", background:"rgba(59,130,246,0.08)", border:"1px solid rgba(59,130,246,0.2)", borderRadius:8 }}>
                  <div style={{ fontSize:11, color:"#60a5fa", fontWeight:600, marginBottom:4 }}>
                    {selectedStates.length} state{selectedStates.length !== 1 ? "s" : ""} selected
                  </div>
                  <div style={{ fontSize:11, color:"var(--text-faint2)", lineHeight:1.6 }}>
                    {selectedStates.sort().join(" · ")}
                  </div>
                </div>
              )}
            </div>
          )}

        </div>
      </div>
    </div>
  );
}

// ── Toggle switch ─────────────────────────────────────────────────────────────
function Toggle({ checked, onChange }) {
  return (
    <div
      onClick={() => onChange(!checked)}
      style={{
        width:44, height:24, borderRadius:12, cursor:"pointer", flexShrink:0,
        background: checked ? "#3b82f6" : "var(--border)",
        position:"relative", transition:"background 0.2s",
      }}
    >
      <div style={{
        position:"absolute", top:3, left: checked ? 23 : 3,
        width:18, height:18, borderRadius:"50%", background:"#fff",
        transition:"left 0.2s", boxShadow:"0 1px 3px rgba(0,0,0,0.4)",
      }}/>
    </div>
  );
}

// ── TicketRow ─────────────────────────────────────────────────────────────────
function TicketRow({ ticket, selected, onClick }) {
  const sm = STATUS_META[ticket.status] || STATUS_META.pending;
  const bg = avatarColor(ticket.from_email || "x");
  return (
    <div
      onClick={onClick}
      style={{
        padding:"12px 14px", cursor:"pointer", borderBottom:"1px solid var(--border-subtle)",
        background: selected ? "var(--bg-selected)" : "transparent",
        borderLeft: selected ? "3px solid #3b82f6" : "3px solid transparent",
        transition:"background 0.1s",
      }}
      onMouseEnter={e => { if (!selected) e.currentTarget.style.background="var(--bg-selected)"; e.currentTarget.style.opacity="0.5"; }}
      onMouseLeave={e => { if (!selected) e.currentTarget.style.background="transparent"; e.currentTarget.style.opacity="1"; }}
    >
      <div style={{ display:"flex", gap:10, alignItems:"flex-start" }}>
        <div style={{ width:32, height:32, borderRadius:"50%", background:bg, display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:700, color:"#fff", flexShrink:0 }}>
          {initials(ticket.from_name, ticket.from_email)}
        </div>
        <div style={{ flex:1, minWidth:0 }}>
          <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:2 }}>
            <div style={{ fontSize:12, fontWeight:600, color:"var(--text-secondary)", whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", maxWidth:130 }}>
              {ticket.from_name || ticket.from_email}
            </div>
            <div style={{ fontSize:10, color:"var(--text-faint2)", flexShrink:0, marginLeft:4 }}>{timeAgo(ticket.submitted_at)}</div>
          </div>
          <div style={{ fontSize:12, color:"var(--text-faint)", whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", marginBottom:5 }}>
            {ticket.subject || "(no subject)"}
          </div>
          <div style={{ display:"flex", alignItems:"center", gap:6 }}>
            <span style={{ fontSize:10, padding:"2px 7px", borderRadius:10, background:sm.bg, color:sm.color, fontWeight:600 }}>
              {sm.label}
            </span>
            {ticket.compliance_verdict && (
              <span style={{ fontSize:10, padding:"2px 7px", borderRadius:10,
                background: VERDICT_META[ticket.compliance_verdict]?.bg,
                color:      VERDICT_META[ticket.compliance_verdict]?.color,
                fontWeight:600 }}>
                {VERDICT_META[ticket.compliance_verdict]?.icon} {ticket.compliance_verdict}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── buildSegments: map violation ranges onto email text ───────────────────────
function buildSegments(text, violations) {
  const ranges = [];
  violations.forEach((v, idx) => {
    const needle = v.problematic_text;
    if (!needle) return;
    let pos = 0;
    while (pos < text.length) {
      const found = text.indexOf(needle, pos);
      if (found === -1) break;
      ranges.push({ start: found, end: found + needle.length, idx });
      pos = found + needle.length;
    }
  });
  ranges.sort((a, b) => a.start - b.start);

  // Remove overlaps
  const clean = [];
  let lastEnd = 0;
  for (const r of ranges) {
    if (r.start >= lastEnd) { clean.push(r); lastEnd = r.end; }
  }

  const segments = [];
  let cursor = 0;
  for (const r of clean) {
    if (r.start > cursor) segments.push({ type:"text", content: text.slice(cursor, r.start) });
    segments.push({ type:"highlight", content: text.slice(r.start, r.end), idx: r.idx });
    cursor = r.end;
  }
  if (cursor < text.length) segments.push({ type:"text", content: text.slice(cursor) });
  return segments;
}

// ── HighlightedEmail ──────────────────────────────────────────────────────────
function HighlightedEmail({ text, violations, onViolationClick, onTooltip, onTooltipClear }) {
  const segments = buildSegments(text, violations);
  return (
    <div style={{ fontSize:13, lineHeight:1.8, whiteSpace:"pre-wrap", wordBreak:"break-word", fontFamily:"inherit" }}>
      {segments.map((seg, i) =>
        seg.type === "text" ? (
          <span key={i} style={{ color:"var(--text-muted)" }}>{seg.content}</span>
        ) : (
          <mark
            key={i}
            onClick={() => onViolationClick(violations[seg.idx])}
            onMouseEnter={e => onTooltip(violations[seg.idx].brief, e.clientX, e.clientY)}
            onMouseMove={e => onTooltip(violations[seg.idx].brief, e.clientX, e.clientY)}
            onMouseLeave={onTooltipClear}
            style={{
              background: "rgba(239,68,68,0.18)",
              borderBottom: "2px solid #ef4444",
              borderRadius: 3,
              color: "#fca5a5",
              cursor: "pointer",
              padding: "0 2px",
              fontStyle: "normal",
              transition: "background 0.1s",
            }}
            onMouseOver={e => e.currentTarget.style.background = "rgba(239,68,68,0.32)"}
            onMouseOut={e => e.currentTarget.style.background = "rgba(239,68,68,0.18)"}
          >
            {seg.content}
          </mark>
        )
      )}
    </div>
  );
}

// ── ViolationPanel: slide-in side panel ──────────────────────────────────────
function ViolationPanel({ violation, editedBody, onReplace, onClose }) {
  const [manualText, setManualText] = useState(violation.suggestion || "");
  useEffect(() => { setManualText(violation.suggestion || ""); }, [violation]);

  return (
    <div style={{
      position: "fixed", top: 52, right: 0,
      width: 380, height: "calc(100vh - 52px)",
      background: "var(--bg-panel)", borderLeft: "1px solid var(--border)",
      zIndex: 200, display: "flex", flexDirection: "column",
      boxShadow: "-8px 0 24px rgba(0,0,0,0.4)",
      animation: "slideIn 0.2s ease",
    }}>
      {/* Panel header */}
      <div style={{ padding:"14px 18px", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", gap:10, background:"var(--bg-sidebar)", flexShrink:0 }}>
        <span style={{ fontSize:14, color:"#ef4444" }}>✗</span>
        <span style={{ fontSize:13, fontWeight:700, color:"var(--text-primary)", flex:1 }}>Violation Detail</span>
        <button onClick={onClose} style={{ background:"none", border:"none", color:"var(--text-faint)", cursor:"pointer", fontSize:16, lineHeight:1, padding:"0 2px" }}>✕</button>
      </div>

      <div style={{ flex:1, overflowY:"auto", padding:"16px 18px", display:"flex", flexDirection:"column", gap:16 }}>

        {/* Rule */}
        <div>
          <div style={panelLabel}>Rule</div>
          <div style={{ fontSize:12, color:"#60a5fa", fontWeight:600 }}>{violation.rule}</div>
        </div>

        {/* Problematic text */}
        <div>
          <div style={panelLabel}>Problematic Text</div>
          <div style={{ background:"rgba(239,68,68,0.1)", border:"1px solid #ef444433", borderRadius:8, padding:"10px 12px", fontSize:13, color:"#fca5a5", lineHeight:1.6, fontStyle:"italic" }}>
            "{violation.problematic_text}"
          </div>
        </div>

        {/* Explanation */}
        <div>
          <div style={panelLabel}>Why This Violates</div>
          <div style={{ fontSize:13, color:"var(--text-muted)", lineHeight:1.7 }}>{violation.explanation}</div>
        </div>

        {/* Suggested replacement */}
        {violation.suggestion && (
          <div>
            <div style={panelLabel}>Suggested Replacement</div>
            <div style={{ background:"rgba(34,197,94,0.08)", border:"1px solid #22c55e33", borderRadius:8, padding:"10px 12px", fontSize:13, color:"#86efac", lineHeight:1.6 }}>
              "{violation.suggestion}"
            </div>
            <button
              onClick={() => onReplace(violation.problematic_text, violation.suggestion)}
              style={{ ...primaryBtn, marginTop:10, padding:"9px 0", fontSize:13 }}
            >
              ↺ Replace with suggestion
            </button>
          </div>
        )}

        {/* Divider */}
        <div style={{ borderTop:"1px solid var(--border)", paddingTop:16 }}>
          <div style={panelLabel}>Edit Manually</div>
          <textarea
            value={manualText}
            onChange={e => setManualText(e.target.value)}
            placeholder="Type your own replacement…"
            style={{ width:"100%", height:90, background:"var(--bg-app)", border:"1px solid var(--border)", borderRadius:8, padding:"9px 12px", color:"var(--text-secondary)", fontSize:13, fontFamily:"inherit", lineHeight:1.6, resize:"vertical", outline:"none" }}
            onFocus={e => e.target.style.borderColor="#3b82f6"}
            onBlur={e => e.target.style.borderColor="var(--border)"}
          />
          <button
            onClick={() => manualText.trim() && onReplace(violation.problematic_text, manualText.trim())}
            disabled={!manualText.trim() || manualText.trim() === violation.problematic_text}
            style={{ ...primaryBtn, marginTop:8, padding:"9px 0", fontSize:13, opacity:(!manualText.trim()||manualText.trim()===violation.problematic_text)?0.4:1, background:"linear-gradient(135deg,var(--text-faint2),var(--bg-selected))" }}
          >
            Apply Manual Edit
          </button>
        </div>
      </div>
    </div>
  );
}

const panelLabel = { fontSize:10, color:"var(--text-faint)", textTransform:"uppercase", letterSpacing:"0.1em", fontWeight:700, marginBottom:6 };

// ── TicketDetail ──────────────────────────────────────────────────────────────
function TicketDetail({ ticket, scanPending, extractPending, isRephrasing, replyText, setReplyText, sendStatus, isSending, emailConfigured, isDeleted, onAction, onSuggestRewrite, onBuildReply, onUseEditedBody, onSendReply, onDelete, onRestore, onRescan }) {
  const sm = STATUS_META[ticket.status] || STATUS_META.pending;
  const vm = ticket.compliance_verdict ? VERDICT_META[ticket.compliance_verdict] : null;
  const [replyOpen, setReplyOpen]         = useState(true);
  const [violations, setViolations]       = useState([]);
  const [editedBody, setEditedBody]       = useState(ticket.body);
  const [hasEdits, setHasEdits]           = useState(false);
  const [selectedViolation, setSelectedViolation] = useState(null);
  const [tooltip, setTooltip]             = useState(null); // {text,x,y}

  // Parse violations whenever ticket changes
  useEffect(() => {
    setEditedBody(ticket.body);
    setHasEdits(false);
    setSelectedViolation(null);
    if (ticket.violations_json) {
      try { setViolations(JSON.parse(ticket.violations_json)); }
      catch { setViolations([]); }
    } else {
      setViolations([]);
    }
  }, [ticket.id, ticket.violations_json]);

  const handleReplace = (original, replacement) => {
    const newBody = editedBody.split(original).join(replacement);
    setEditedBody(newBody);
    setHasEdits(true);
    setSelectedViolation(null);
  };

  const showTooltip = (text, x, y) => setTooltip({ text, x, y });
  const clearTooltip = () => setTooltip(null);

  const activeViolations = violations.filter(v => editedBody.includes(v.problematic_text));

  return (
    <>
      {/* Floating tooltip */}
      {tooltip && (
        <div style={{
          position:"fixed", left: tooltip.x + 12, top: tooltip.y - 36,
          background:"var(--border)", color:"var(--text-secondary-alt)", padding:"6px 10px",
          borderRadius:7, fontSize:12, zIndex:500, pointerEvents:"none",
          maxWidth:260, boxShadow:"0 4px 16px rgba(0,0,0,0.6)",
          border:"1px solid var(--text-faint2)", lineHeight:1.4,
        }}>
          {tooltip.text}
        </div>
      )}

      {/* Violation side panel */}
      {selectedViolation && (
        <ViolationPanel
          violation={selectedViolation}
          editedBody={editedBody}
          onReplace={handleReplace}
          onClose={() => setSelectedViolation(null)}
        />
      )}

    <div style={{ flex:1, display:"flex", flexDirection:"column" }}>

      {/* Ticket header */}
      <div style={{ padding:"16px 24px", borderBottom:"1px solid var(--border)", background:"var(--bg-sidebar)", flexShrink:0 }}>
        <div style={{ display:"flex", alignItems:"flex-start", gap:12 }}>
          <div style={{ width:40, height:40, borderRadius:"50%", background:avatarColor(ticket.from_email||"x"), display:"flex", alignItems:"center", justifyContent:"center", fontSize:13, fontWeight:700, color:"#fff", flexShrink:0 }}>
            {initials(ticket.from_name, ticket.from_email)}
          </div>
          <div style={{ flex:1 }}>
            <div style={{ fontSize:15, fontWeight:700, color:"var(--text-primary)", marginBottom:3 }}>{ticket.subject || "(no subject)"}</div>
            <div style={{ fontSize:12, color:"var(--text-faint)" }}>
              From: <span style={{ color:"var(--text-muted)" }}>{ticket.from_name ? `${ticket.from_name} <${ticket.from_email}>` : ticket.from_email}</span>
              <span style={{ marginLeft:16 }}>Received: <span style={{ color:"var(--text-muted)" }}>{ticket.submitted_at ? new Date(ticket.submitted_at).toLocaleString() : "—"}</span></span>
              {ticket.replied_at && <span style={{ marginLeft:16, color:"#22c55e" }}>✓ Replied {timeAgo(ticket.replied_at)}</span>}
            </div>
          </div>
          {/* Status controls */}
          <div style={{ display:"flex", gap:8, alignItems:"center", flexShrink:0 }}>
            <span style={{ fontSize:11, padding:"4px 10px", borderRadius:12, background:sm.bg, color:sm.color, fontWeight:600 }}>{sm.label}</span>
            {isDeleted ? (
              <button onClick={onRestore} style={{ ...actionBtn, background:"rgba(34,197,94,0.1)", color:"#22c55e", border:"1px solid #22c55e33" }}>↩ Restore</button>
            ) : (
              <>
                {ticket.status !== "approved" && (
                  <button onClick={() => onAction("approved")} style={{ ...actionBtn, background:"rgba(34,197,94,0.1)", color:"#22c55e", border:"1px solid #22c55e33" }}>✓ Approve</button>
                )}
                {ticket.status !== "changes_requested" && (
                  <button onClick={() => onAction("changes_requested")} style={{ ...actionBtn, background:"rgba(249,115,22,0.1)", color:"#f97316", border:"1px solid #f9731633" }}>↺ Request Changes</button>
                )}
                {ticket.status !== "rejected" && (
                  <button onClick={() => onAction("rejected")} style={{ ...actionBtn, background:"rgba(239,68,68,0.1)", color:"#ef4444", border:"1px solid #ef444433" }}>✗ Reject</button>
                )}
                <div style={{ width:1, height:20, background:"var(--border)", margin:"0 2px" }} />
                <button onClick={onDelete} style={{ ...actionBtn, background:"transparent", color:"var(--text-faint)", border:"1px solid var(--border)" }}>🗑 Delete</button>
              </>
            )}
          </div>
        </div>
      </div>

      <div style={{ flex:1, overflowY:"auto", padding:"20px 24px", display:"flex", flexDirection:"column", gap:16 }}>

        {/* Email body with highlights */}
        <Section
          title="Email Content"
          badge={
            extractPending
              ? <span style={{ fontSize:11, color:"var(--text-faint)", display:"flex", alignItems:"center", gap:5 }}><Spinner size={10}/> Re-scanning to sync highlights with analysis…</span>
              : activeViolations.length > 0
              ? <span style={{ fontSize:11, color:"#ef4444" }}>⚑ {activeViolations.length} issue{activeViolations.length!==1?"s":""} — click highlighted text</span>
              : hasEdits
              ? <span style={{ fontSize:11, color:"#22c55e" }}>✓ All issues resolved</span>
              : null
          }
        >
          {activeViolations.length > 0 ? (
            <HighlightedEmail
              text={editedBody}
              violations={violations}
              onViolationClick={setSelectedViolation}
              onTooltip={showTooltip}
              onTooltipClear={clearTooltip}
            />
          ) : (
            <pre style={{ fontSize:13, lineHeight:1.8, color: hasEdits ? "#86efac" : "var(--text-muted)", whiteSpace:"pre-wrap", wordBreak:"break-word", fontFamily:"inherit", margin:0 }}>
              {editedBody}
            </pre>
          )}
          {hasEdits && (
            <button
              onClick={() => onUseEditedBody(editedBody)}
              style={{ ...ghostBtn, marginTop:10, fontSize:11 }}
            >
              ↑ Use corrected version in reply
            </button>
          )}
        </Section>

        {/* Verdict + actions row */}
        <div style={{ display:"flex", alignItems:"center", gap:10, padding:"4px 0" }}>
          {scanPending && !ticket.compliance_verdict ? (
            <span style={{ display:"flex", alignItems:"center", gap:8, color:"var(--text-faint)", fontSize:13 }}>
              <Spinner /> Analyzing against FINRA rules…
            </span>
          ) : vm ? (
            <span style={{ fontSize:12, padding:"4px 12px", borderRadius:10, background:vm.bg, color:vm.color, fontWeight:700 }}>{vm.icon} {ticket.compliance_verdict}</span>
          ) : null}

          {ticket.compliance_verdict === "VIOLATIONS FOUND" && !ticket.suggested_rewrite && !isRephrasing && (
            <button onClick={onSuggestRewrite} style={{ ...ghostBtn, padding:"5px 12px", fontSize:12 }}>
              ✦ Suggest Full Compliant Rewrite
            </button>
          )}
          {isRephrasing && (
            <span style={{ display:"flex", alignItems:"center", gap:6, color:"var(--text-faint)", fontSize:12 }}>
              <Spinner size={10}/> Generating compliant version…
            </span>
          )}

          <button onClick={onRescan} style={{ ...ghostBtn, padding:"5px 12px", fontSize:12, marginLeft:"auto", color:"var(--text-faint)", borderColor:"var(--border)" }}>
            ↺ Re-scan
          </button>
        </div>

        {/* Suggested rewrite */}
        {ticket.suggested_rewrite && (
          <Section title="Suggested Compliant Version" badge={<span style={{ fontSize:11, color:"#22c55e" }}>✦ Auto-generated</span>}>
            <pre style={{ fontSize:13, lineHeight:1.8, color:"#86efac", whiteSpace:"pre-wrap", wordBreak:"break-word", fontFamily:"inherit", margin:0 }}>
              {ticket.suggested_rewrite}
            </pre>
            <button onClick={onBuildReply} style={{ ...ghostBtn, marginTop:10, fontSize:11 }}>
              ↑ Refresh reply with this rewrite
            </button>
          </Section>
        )}

        {/* Reply draft — used by action buttons */}
        <Section
          title="Reply Draft"
          badge={<span style={{ fontSize:11, color:"var(--text-faint2)" }}>Sent automatically when you Approve / Request Changes / Reject</span>}
          collapsible
          open={replyOpen}
          onToggle={() => setReplyOpen(o=>!o)}
        >
          {replyOpen && (
            <>
              <textarea
                value={replyText}
                onChange={e => setReplyText(e.target.value)}
                style={{ width:"100%", height:200, background:"var(--bg-app)", border:"1px solid var(--border)", borderRadius:8, padding:"12px 14px", color:"var(--text-muted)", fontSize:13, fontFamily:"'SF Mono','Fira Code',monospace", lineHeight:1.7, resize:"vertical", outline:"none" }}
                onFocus={e => e.target.style.borderColor="#3b82f6"}
                onBlur={e => e.target.style.borderColor="var(--border)"}
              />
              <div style={{ fontSize:11, color:"var(--text-faint2)", marginTop:6 }}>
                The action buttons above will open a confirmation window where you can edit this draft before sending.
              </div>
            </>
          )}
        </Section>
      </div>
    </div>
    </>
  );
}

// ── Small reusable components ─────────────────────────────────────────────────
function Section({ title, badge, children, collapsible, open, onToggle }) {
  return (
    <div style={{ background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:12, overflow:"hidden" }}>
      <div
        onClick={collapsible ? onToggle : undefined}
        style={{ padding:"11px 16px", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", gap:8, cursor:collapsible?"pointer":"default" }}
      >
        {collapsible && <span style={{ fontSize:10, color:"var(--text-faint2)" }}>{open?"▼":"▶"}</span>}
        <span style={{ fontSize:12, fontWeight:600, color:"var(--text-muted)", textTransform:"uppercase", letterSpacing:"0.08em" }}>{title}</span>
        {badge && <span style={{ marginLeft:"auto" }}>{badge}</span>}
      </div>
      {(!collapsible || open) && (
        <div style={{ padding:"14px 16px" }}>{children}</div>
      )}
    </div>
  );
}

function StatusDot({ ok, label }) {
  return (
    <div style={{ display:"flex", alignItems:"center", gap:5 }}>
      <div style={{ width:6, height:6, borderRadius:"50%", background: ok?"#22c55e":"var(--text-faint)" }}/>
      <span style={{ fontSize:11, color:"var(--text-faint)" }}>{label}</span>
    </div>
  );
}

function Modal({ title, onClose, children }) {
  return (
    <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.7)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:100 }}>
      <div style={{ background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:14, padding:24, width:540, maxWidth:"90vw", maxHeight:"90vh", overflowY:"auto" }}>
        <div style={{ display:"flex", justifyContent:"space-between", marginBottom:18 }}>
          <span style={{ fontSize:15, fontWeight:700, color:"var(--text-primary)" }}>{title}</span>
          <button onClick={onClose} style={{ background:"none", border:"none", color:"var(--text-faint)", cursor:"pointer", fontSize:18, lineHeight:1 }}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Field({ label, children, style }) {
  return (
    <div style={{ display:"flex", flexDirection:"column", gap:4, ...style }}>
      <label style={{ fontSize:11, color:"var(--text-faint)", textTransform:"uppercase", letterSpacing:"0.08em", fontWeight:600 }}>{label}</label>
      {children}
    </div>
  );
}

function EmptyState({ onNew }) {
  return (
    <div style={{ flex:1, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:12, color:"var(--border)" }}>
      <div style={{ fontSize:40 }}>⚖</div>
      <div style={{ fontSize:14, color:"var(--text-faint2)", fontWeight:600 }}>Select a ticket to review</div>
      <div style={{ fontSize:13, color:"var(--border)", textAlign:"center", maxWidth:300, lineHeight:1.6 }}>
        Incoming emails are automatically scanned for FINRA compliance violations.
      </div>
      <button onClick={onNew} style={{ ...primaryBtn, width:"auto", padding:"9px 20px", marginTop:8 }}>+ New Ticket</button>
    </div>
  );
}

function Spinner({ size = 14 }) {
  return (
    <div style={{ width:size, height:size, border:`2px solid var(--border)`, borderTop:`2px solid #3b82f6`, borderRadius:"50%", animation:"spin 0.7s linear infinite", flexShrink:0 }} />
  );
}

// ── ActionModal ───────────────────────────────────────────────────────────────
function ActionModal({ action, replyText, setReplyText, toEmail, emailConfigured, isLoading, onConfirm, onCancel }) {
  return (
    <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.75)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:300 }}>
      <div style={{ background:"var(--bg-panel)", border:`1px solid ${action.color}44`, borderRadius:14, width:580, maxWidth:"90vw", maxHeight:"88vh", display:"flex", flexDirection:"column", overflow:"hidden", boxShadow:`0 0 40px ${action.color}22` }}>

        {/* Header */}
        <div style={{ padding:"16px 20px", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", gap:10, background:"var(--bg-sidebar)" }}>
          <div style={{ width:30, height:30, borderRadius:"50%", background:action.color+"22", border:`1px solid ${action.color}55`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:14, color:action.color, fontWeight:700, flexShrink:0 }}>
            {action.icon}
          </div>
          <div>
            <div style={{ fontSize:14, fontWeight:700, color:"var(--text-primary)" }}>{action.label}</div>
            <div style={{ fontSize:11, color:"var(--text-faint)", marginTop:1 }}>
              {emailConfigured && toEmail
                ? `Will update status and email ${toEmail}`
                : "Will update ticket status"}
            </div>
          </div>
          <button onClick={onCancel} style={{ marginLeft:"auto", background:"none", border:"none", color:"var(--text-faint)", cursor:"pointer", fontSize:18, lineHeight:1, padding:"2px 4px" }}>✕</button>
        </div>

        {/* Reply editor */}
        <div style={{ flex:1, overflowY:"auto", padding:"16px 20px", display:"flex", flexDirection:"column", gap:8 }}>
          <div style={{ fontSize:10, color:"var(--text-faint)", textTransform:"uppercase", letterSpacing:"0.1em", fontWeight:700 }}>
            {emailConfigured ? "Reply Email — edit before sending" : "Reply Text (SMTP not configured — for reference only)"}
          </div>
          <textarea
            value={replyText}
            onChange={e => setReplyText(e.target.value)}
            style={{ flex:1, minHeight:280, background:"var(--bg-app)", border:"1px solid var(--border)", borderRadius:8, padding:"12px 14px", color:"var(--text-secondary)", fontSize:13, fontFamily:"'SF Mono','Fira Code',monospace", lineHeight:1.7, resize:"vertical", outline:"none" }}
            onFocus={e => e.target.style.borderColor="#3b82f6"}
            onBlur={e => e.target.style.borderColor="var(--border)"}
          />
        </div>

        {/* Footer buttons */}
        <div style={{ padding:"14px 20px", borderTop:"1px solid var(--border)", display:"flex", gap:8, alignItems:"center", background:"var(--bg-sidebar)" }}>
          <button onClick={onCancel} style={{ ...ghostBtn }}>Cancel</button>
          <div style={{ flex:1 }} />
          {emailConfigured && toEmail && (
            <button
              onClick={() => onConfirm(false)}
              disabled={isLoading}
              style={{ ...ghostBtn, color:"var(--text-muted)", opacity:isLoading?0.5:1 }}
            >
              {isLoading ? "…" : "Update status only"}
            </button>
          )}
          <button
            onClick={() => onConfirm(emailConfigured && !!toEmail)}
            disabled={isLoading}
            style={{
              padding:"9px 22px", borderRadius:9, border:"none", cursor:isLoading?"not-allowed":"pointer",
              background: action.color, color:"#fff", fontSize:13, fontWeight:700,
              fontFamily:"inherit", opacity:isLoading?0.6:1,
              display:"flex", alignItems:"center", gap:6,
            }}
          >
            {isLoading
              ? <><Spinner size={13} /> Processing…</>
              : emailConfigured && toEmail
              ? `${action.label} & Send Reply`
              : action.label}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Shared styles ─────────────────────────────────────────────────────────────
const inputStyle = {
  background:"var(--bg-app)", border:"1px solid var(--border)", borderRadius:8,
  padding:"8px 12px", color:"var(--text-secondary-alt)", fontSize:13, fontFamily:"inherit", outline:"none", width:"100%",
};

const primaryBtn = {
  background:"linear-gradient(135deg,#1d4ed8,#7c3aed)", border:"none", borderRadius:9,
  color:"#fff", padding:"10px 0", cursor:"pointer", fontSize:13, fontWeight:600,
  fontFamily:"inherit", display:"flex", alignItems:"center", justifyContent:"center", gap:6, width:"100%",
};

const ghostBtn = {
  background:"transparent", border:"1px solid var(--border)", borderRadius:7,
  color:"var(--text-faint)", padding:"6px 12px", cursor:"pointer", fontSize:12,
  fontFamily:"inherit", display:"inline-flex", alignItems:"center", gap:5,
};

const actionBtn = {
  padding:"5px 12px", borderRadius:7, cursor:"pointer", fontSize:12,
  fontWeight:600, fontFamily:"inherit",
};

const topBtnStyle = {
  background:"var(--bg-panel)", border:"1px solid var(--border)", borderRadius:6,
  color:"var(--text-muted)", padding:"4px 10px", cursor:"pointer", fontSize:11,
  fontFamily:"inherit",
};
