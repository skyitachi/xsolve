import SwiftUI

// MARK: - 学习档案（student-memory.html）

struct MemoryView: View {
    @EnvironmentObject var model: AppModel
    let api = APIClient.shared

    @State private var overview: MemoryOverview?
    @State private var days = 30
    @State private var errorText: String?
    @State private var consolidating = false
    @State private var consolidateMsg: String?
    @State private var adminStudentId: String = ""

    private var studentParam: String? {
        if model.user?.role == "parent" { return model.viewStudentId }
        if model.user?.is_admin == true { return adminStudentId.isEmpty ? nil : adminStudentId }
        return nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Label("学习档案", systemImage: "brain").font(.title2.weight(.semibold))
                    Spacer()
                    Picker("范围", selection: $days) {
                        Text("30 天").tag(30)
                        Text("90 天").tag(90)
                        Text("180 天").tag(180)
                    }
                    .frame(width: 160)
                    if model.user?.role == "parent", let kids = model.user?.children, kids.count > 1 {
                        Picker("孩子", selection: Binding(get: { model.viewStudentId }, set: { model.switchChild($0 ?? "") })) {
                            ForEach(kids) { k in
                                Text(k.display_name ?? k.username).tag(k.id as String?)
                            }
                        }
                        .frame(width: 140)
                    }
                    if model.user?.is_admin == true {
                        TextField("studentId（管理员必填）", text: $adminStudentId)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 200)
                            .font(.system(size: 11, design: .monospaced))
                    }
                    Button {
                        Task { await consolidate() }
                    } label: {
                        if consolidating { ProgressView().controlSize(.small) }
                        else { Label("刷新画像", systemImage: "wand.and.stars") }
                    }
                    .buttonStyle(.softAccentCompact)
                    .disabled(consolidating)
                }

                if let e = errorText { Text(e).foregroundStyle(Color.semanticDanger) }
                if let m = consolidateMsg { Text(m).foregroundStyle(Color.textSecondary).font(.footnote) }

                if let o = overview {
                    // 概览统计卡
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 4), spacing: 12) {
                        StatCard(title: "累计作答", value: "\(o.stats.total)", color: .inkPrimary)
                        StatCard(title: "答对", value: "\(o.stats.correct)", color: .semanticOk)
                        StatCard(title: "正确率", value: "\(o.stats.rate)%", color: o.stats.rate >= 70 ? .semanticOk : .semanticWarn)
                        StatCard(title: "最近作答", value: fmtDate(o.stats.last_at), color: .textSecondary)
                    }

                    // 画像
                    if let p = o.profile {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("AI 画像").font(.headline).foregroundStyle(Color.inkPrimary)
                            HStack(spacing: 8) {
                                if let lv = p.level { Tag("水平：\(lv)") }
                                if let ind = p.independence { Tag("独立性：\(ind)") }
                                Text("更新于 \(fmtDate(p.updated_at))").font(.caption2).foregroundStyle(Color.textTertiary)
                            }
                            if let n = p.narrative, !n.isEmpty {
                                Text(n).font(.callout)
                                    .foregroundStyle(Color.inkPrimary)
                                    .lineSpacing(3)
                                    .padding(13)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(Color.hairline, lineWidth: 1)
                                    )
                            }
                        }
                        .cardSurface(padding: 18)
                    }

                    // 每日正确率
                    if !o.daily.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("每日正确率（\(days) 天）").font(.headline).foregroundStyle(Color.inkPrimary)
                            DailyAccuracyChart(rows: o.daily)
                        }
                        .cardSurface(padding: 18)
                    }

                    HStack(alignment: .top, spacing: 12) {
                        masteryPane(o)
                        scratchPane(o)
                    }
                    .frame(minHeight: 280)

                    HStack(alignment: .top, spacing: 12) {
                        attemptsPane(o)
                        factsPane(o)
                    }
                    .frame(minHeight: 280)
                } else if errorText == nil {
                    ProgressView("加载中…").frame(maxWidth: .infinity).padding(40)
                }
            }
            .padding(20)
        }
        .background(Color.canvasBG)
        .onAppear { Task { await load() } }
        .onChange(of: days) { _ in Task { await load() } }
        .onChange(of: adminStudentId) { _ in Task { await load() } }
        .onChange(of: model.viewStudentId) { _ in Task { await load() } }
    }

    /// 主题掌握度面板（对齐 Web Crisp Studio 顶部语义色条 + 进度条轻卡片）
    @ViewBuilder
    private func masteryPane(_ o: MemoryOverview) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("主题掌握度").font(.headline).foregroundStyle(Color.inkPrimary)
            if o.mastery.isEmpty {
                Text("暂无数据").font(.footnote).foregroundStyle(Color.textTertiary)
            }
            ForEach(o.mastery) { m in
                masteryRow(m)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .cardSurface(padding: 16)
    }

    @ViewBuilder
    private func masteryRow(_ m: MasteryRow) -> some View {
        let pct = Int(m.mastery)
        let width = CGFloat(max(0.04, min(1.0, Double(m.mastery) / 100.0)))
        let tone = masteryColor(pct)
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(m.topic).font(.system(size: 13, weight: .medium)).foregroundStyle(Color.inkPrimary)
                Spacer()
                Text("\(m.correct)/\(m.attempts)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Color.textTertiary)
                Text("\(pct)%")
                    .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(tone)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.surfaceControl)
                    Capsule().fill(tone)
                        .frame(width: geo.size.width * width)
                }
            }
            .frame(height: 6)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func scratchPane(_ o: MemoryOverview) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("动笔演算习惯", systemImage: "pencil.and.outline")
                .font(.headline)
                .foregroundStyle(Color.inkPrimary)
            if let s = o.scratch {
                Tag("动笔轮次占比 \(Int(((s.scratch_turn_ratio ?? 0) * 100).rounded()))%")
                Tag("动笔作答 \(s.attempts_with_scratch ?? 0) 次 / 不动笔 \(s.attempts_without_scratch ?? 0) 次")
                if let w = s.accuracy_with_scratch, let wo = s.accuracy_without_scratch {
                    Tag("动笔正确率 \(Int(w * 100))% vs 不动笔 \(Int(wo * 100))%")
                }
            } else {
                Text("暂无数据").font(.footnote).foregroundStyle(Color.textTertiary)
            }
            if let ed = o.error_distribution, !ed.isEmpty {
                Rectangle().fill(Color.hairlineSubtle).frame(height: 1).padding(.vertical, 4)
                Text("错因分布").font(.headline).foregroundStyle(Color.inkPrimary)
                ForEach(ed) { e in
                    HStack {
                        Text(e.error_type).font(.callout).foregroundStyle(Color.inkPrimary)
                        Spacer()
                        SoftTag(text: "×\(e.count)", color: .semanticDanger)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .cardSurface(padding: 16)
    }

    @ViewBuilder
    private func attemptsPane(_ o: MemoryOverview) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("最近作答").font(.headline).foregroundStyle(Color.inkPrimary)
            Table(o.attempts) {
                TableColumn("时间") { Text(fmtDate($0.created_at)) }.width(90)
                TableColumn("主题") { Text($0.topic ?? "—") }.width(100)
                TableColumn("答案") { Text($0.user_answer ?? "") }
                TableColumn("对错") { row in
                    Image(systemName: row.correct ? "checkmark.circle.fill" : "xmark.circle.fill")
                        .foregroundStyle(row.correct ? Color.semanticOk : Color.semanticDanger)
                }.width(36)
                TableColumn("错因") { Text($0.error_type ?? "") }.width(60)
            }
            .frame(minHeight: 220)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .cardSurface(padding: 16)
    }

    @ViewBuilder
    private func factsPane(_ o: MemoryOverview) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("AI 记住的观察").font(.headline).foregroundStyle(Color.inkPrimary)
            if o.facts.isEmpty { Text("暂无").font(.footnote).foregroundStyle(Color.textTertiary) }
            ForEach(o.facts) { f in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        SoftTag(text: f.kind ?? "观察")
                        Spacer()
                        Text(fmtDate(f.created_at)).font(.caption2).foregroundStyle(Color.textTertiary)
                    }
                    Text(f.content ?? "").font(.callout).foregroundStyle(Color.inkPrimary)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Color.hairline, lineWidth: 1))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .cardSurface(padding: 16)
    }

    private func masteryColor(_ v: Int) -> Color {
        v >= 80 ? .semanticOk : (v >= 60 ? .semanticWarn : .semanticDanger)
    }

    private func load() async {
        errorText = nil
        var q: [String: String] = ["days": String(days)]
        if let s = studentParam { q["studentId"] = s }
        do {
            overview = try await api.request("GET", "api/memory/overview", query: q, body: nil as [String: String]?)
        } catch {
            self.errorText = error.localizedDescription
        }
    }

    private func consolidate() async {
        consolidating = true
        defer { consolidating = false }
        var q: [String: String] = [:]
        if let s = studentParam { q["studentId"] = s }
        do {
            let r = try await api.requestOK("POST", "api/memory/consolidate", query: q.isEmpty ? nil : q, body: Empty())
            consolidateMsg = r["message"]?.stringValue ?? r["facts_added"].map { "新增 \($0) 条观察" }?.description ?? "已刷新"
            await load()
        } catch {
            consolidateMsg = "失败：\(error.localizedDescription)"
        }
    }
}

// MARK: - 小组件

struct Tag: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(Color.brand)
            .padding(.horizontal, 9).padding(.vertical, 3)
            .background(Color.brandSoft, in: Capsule())
            .overlay(Capsule().strokeBorder(Color.brandBorder, lineWidth: 1))
    }
}

struct StatCard: View {
    let title: String
    let value: String
    let color: Color
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(Color.textSecondary)
            Text(value).font(.system(size: 22, weight: .bold)).monospacedDigit().foregroundColor(color)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface(padding: 15, radius: 14)
    }
}

struct DailyAccuracyChart: View {
    let rows: [DailyAccuracyRow]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .bottom, spacing: 4) {
                ForEach(rows) { r in
                    VStack(spacing: 3) {
                        RoundedRectangle(cornerRadius: 3, style: .continuous)
                            .fill(r.rate >= 75 ? Color.brand : (r.rate >= 50 ? Color.semanticWarn : Color.semanticDanger))
                            .frame(height: max(4, CGFloat(r.rate)))
                        Text(String(r.day.suffix(5)))
                            .font(.system(size: 8))
                            .foregroundStyle(Color.textTertiary)
                            .rotationEffect(.degrees(-45))
                    }
                    .frame(maxHeight: 104, alignment: .bottom)
                    .help("\(r.day)：\(r.correct)/\(r.total)（\(r.rate)%）")
                }
            }
            .frame(height: 124)
        }
    }
}
