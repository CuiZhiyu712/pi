"""Validation and scheduling for versioned workflow graphs."""
import re


VARIABLE = re.compile(r"\{\{(input|[1-6])\}\}")


def configure(steps, rules):
    if not isinstance(rules, list) or len(rules) != len(steps):
        raise ValueError("节点配置与画布不一致。")
    for index, (step, rule) in enumerate(zip(steps, rules)):
        if not isinstance(rule, dict):
            raise ValueError("节点配置格式错误。")
        parents = rule.get("parents")
        if parents is not None:
            if not isinstance(parents, list) or any(
                type(p) is not int or p == index or not 0 <= p < len(steps) for p in parents
            ) or len(set(parents)) != len(parents):
                raise ValueError("输入连线无效，请检查节点来源。")
            step["parents"] = sorted(parents)
        op = rule.get("op", "always")
        term = rule.get("term", "")
        approval = rule.get("approval", False)
        repeat = rule.get("repeat", 1)
        if op not in ("always", "contains", "excludes") or not isinstance(term, str):
            raise ValueError("不支持此条件。")
        if op != "always" and not 1 <= len(term.strip()) <= 80:
            raise ValueError("请填写 1 至 80 字的条件关键词。")
        if type(approval) is not bool or type(repeat) is not int or not 1 <= repeat <= 3:
            raise ValueError("请检查审批设置和执行轮数。")
        step.update(op=op, term=term.strip() if op != "always" else "", approval=approval, repeat=repeat)
        template = rule.get("mapping", "")
        if not isinstance(template, str) or len(template) > 1000 or "\0" in template:
            raise ValueError("输入模板最多 1000 字。")
        if template.strip():
            refs = VARIABLE.findall(template)
            remaining_text = VARIABLE.sub("", template)
            if "{{" in remaining_text or "}}" in remaining_text or len(refs) > 6:
                raise ValueError("仅可引用 {{input}} 或上游节点序号，最多 6 处。")
            if any(ref != "input" and int(ref)-1 not in parents_of(steps, index) for ref in refs):
                raise ValueError(f"节点 {index+1} 引用了未连接的节点。")
            step["mapping"] = template.strip()
        kind = rule.get("kind", "agent")
        if kind not in ("agent", "merge", "retrieve"):
            raise ValueError("未知节点类型。")
        if kind == "retrieve" and step["mode"] == "chat":
            raise ValueError("资料检索节点需选择使用知识库的智能体。")
        if kind != "agent":
            step.update(kind=kind, repeat=1)
    remaining = set(range(len(steps)))
    while remaining:
        ready = {i for i in remaining if remaining.isdisjoint(parents_of(steps, i))}
        if not ready:
            raise ValueError("连线形成循环，请断开回路，改用节点的执行轮数。")
        remaining -= ready


def parents_of(steps, i):
    return steps[i].get("parents", [i-1] if i else [])


def inputs(steps, results, i, prompt):
    if steps[i].get("mapping"):
        def substitute(match):
            ref = match[1]
            if ref == "input":
                return prompt
            result = results[int(ref)-1]
            return result["answer"][:6000] if result["state"] == "done" else ""
        return VARIABLE.sub(substitute, steps[i]["mapping"])
    parents = parents_of(steps, i)
    if not parents:
        return prompt
    pieces = [f"节点 {p+1} · {steps[p]['name']}：{results[p]['answer'][:6000]}"
              for p in parents if results[p]["state"] == "done"]
    return "\n".join(pieces)


def schedule(steps, results, prompt):
    """Propagate skipped branches, then return ready nodes and the first approval barrier."""
    while True:
        changed = False
        ready = []
        waiting = None
        for i, step in enumerate(steps):
            result = results[i]
            if result["state"] not in ("pending", "approved"):
                continue
            if any(results[p]["state"] not in ("done", "skipped") for p in parents_of(steps, i)):
                continue
            parents = parents_of(steps, i)
            source = "\n".join(results[p]["answer"] for p in parents if results[p]["state"] == "done") if parents else prompt
            term = step.get("term", "").casefold()
            op = step.get("op", "always")
            if not source or (op == "contains" and term not in source.casefold()) or (
                    op == "excludes" and term in source.casefold()):
                result["state"] = "skipped"
                changed = True
            elif step.get("approval") and result["state"] != "approved":
                if waiting is None:
                    waiting = i
            else:
                ready.append(i)
        if not changed:
            return ready, waiting
