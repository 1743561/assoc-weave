"""Frozen R03-G intent routing, text-only; not authorization."""
import re
from asw_assoc_core import clean,reject,CRED,exact_terms
REACTION=re.compile(r'^(?:哈+|嘻+|呵+|嘿+|哇+|呜+|啦+|嗯哼|耶+|好耶|好可爱|真棒|太棒|厉害|真厉害|哎呀|啊哈|喔+|哦+|wow|lol|233+|666+|你好|早(?:上好|安)?|午安|中午好|下午好|晚上好|晚安|嗨+|哈喽|hello|hi|hey|拜拜|再见)$',re.I)
ACTION=re.compile(r'^(?:(?:我|你|她|他)(?:轻轻地?|慢慢地?|悄悄地?|用力地?)?)?(?:抱(?:抱|住|了抱|一下)?|拥抱|贴贴|贴近|摸摸(?:头)?|揉揉(?:头)?|亲亲|亲一下|蹭蹭|蹭了蹭|拍了拍|牵手|挥挥手|点点头|摇摇头)(?:了)?(?:你|我|她|他|头|手|脑袋)?(?:了|一下|吧|呀|嘛|呢)?$')
STAGE=re.compile(r'^\s*(?:[(（][^()（）]{1,100}[)）]|\*[^*]{1,100}\*)\s*[。！？!?~～\s]*$')
def routine_only(q):
    # Generic isolated social gestures, never topic-specific user phrases.
    # A meaningful discourse reference is not a bare stage action even when
    # written in parentheses. Text outside stage direction is left intact.
    q=q.strip()
    if STAGE.fullmatch(q) and not re.search(r'记得|想起|上次|之前|以前|曾经|那(?:次|趟|场|件|枚|本|段|回|天)|来着|刚才',q):return True
    words=[re.sub(r'[~～…。！？!?,，、;；：:\s]+','',w) for w in re.split(r'[。！？!?,，、;；：:\s]+',q)]
    words=[w for w in words if w]
    return bool(words) and all(REACTION.fullmatch(w) or ACTION.fullmatch(w) for w in words)

# These are intent markers rather than topic vocabulary. In particular, plain
# "过去", "又", "想" and "重新" are not by themselves evidence of recalling.
HIST=re.compile(r'还记得|记得.{1,}|回忆|回想|想起|忆起|上次|先前|之前|以前|曾经|那(?:次|趟|场|件|枚|本|段|回|天|时候|幕)|来着|刚才(?:说|提|讲|那个|那件)|再(?:看|想|聊|谈)(?:那|这)')
ELLIPSIS=re.compile(r'那个|那件|这个|这件|它(?:的|最|还|呢)|他(?:的|也|呢)|她(?:的|也|呢)|还有|(?:又|也)(?:是|有)|刚才|之前说的|上次说的')
SHIFT=re.compile(r'换个话题|另一个(?:话题|问题)|转个话题|说到别的|先不谈这个|不说这个了|顺便问(?:一下|下)?')
# Scoped *request to suppress recalling*, not arbitrary lexical negation such
# as "不靠钉子" or "之前没有提到".
DENIAL=re.compile(r'(?:(?:先|暂时)?不(?:用|必|需要)|别|不要|不想|停止)(?:再|去|一直)?(?:回忆|回想|想起(?:来)?|记起|提起|提到|翻出(?:旧)?记忆)|(?:不是说这个|别提这个|不聊这个了)')
CONTRAST=re.compile(r'[，。；！？,;!?]*(?:但是|不过|而是|但(?=还|我|你|那|上次|之前))')
# Prospective information/task cues, independently of the content/subject.
# An explicit historical query can ask the same action, e.g. “介绍上次那本书”.
NEW_TASK=re.compile(r'^(?:(?:请|能不能|可以|能|帮忙|麻烦|现在|今天|我想|我要)\s*)*(?:帮我)?(?:给我)?(?:查(?:一?下|查)|搜索|搜(?:一?下|搜)|翻译|生成|创作|写(?:一|个|点)|画(?:一|个)|算(?:一?下|算)|讲讲|介绍(?:一?下)?|解释(?:一?下)?|推荐(?:一?下)?)')
STAGE_FRAGMENT=re.compile(r'[(（][^()（）]{1,100}[)）]|\*[^*]{1,100}\*')
# Strip only referring/question scaffolding; no ambiguous nested repeat
# patterns. A residual subject means the cue has meaningful content.
AMBIG_TOKEN=re.compile(r'还记得|还知道|记得|知道|想起|说过|说的|提到|讲过|讲的|上次|以前|之前|刚才|那个|那件|那次|这个|这件|什么|哪个|哪件|哪儿|哪里|事情|东西|事儿|怎么样了|怎么样|为什么|有没有|没有|有吗|来着|是什么|还好|情况|事|啥|谁|你|我|他|她|它|还|的|是|了|吗|嘛|呢|吧|啊|呀|啦|些|个|哪|就|怎么|叫|看|过')
NO_RECALL_ACK=re.compile(r'^(?:不记得(?:了)?|记不得(?:了)?|忘了|没有印象|没印象|想不起来(?:了)?|不知道|没想起来(?:了)?)$',re.I)

PUNCT=re.compile(r'[　\s~～…，。！？!?,、；;：:()（）【】*]+')
ACTION_SCENE=re.compile(r'^(?:哈+|嘿+|嘻+|嗯+|哦+|唔+|喵+|啊+|嗨+|你好|早上好|晚上好|晚安|早安|好呀|好了|对呀|好可爱|好耶|耶+|诶+)$')

def _cue(raw,prev):
    """Extract current intent segment, never borrow the denied old subject.

    Returns (cue, context, explicit historical, error).
    """
    if not isinstance(raw,str) or not raw.strip():return '', '', False, 'empty'
    if CRED.search(raw):return '', '', False,'credential'
    raw=raw.strip();prev=clean(prev) if isinstance(prev,str) else ''
    if not prev or len(prev)>160 or reject(prev) or CRED.search(prev) or routine_only(prev):prev=''
    # A direct no-recall request with a contrast may explicitly redirect to
    # another remembered episode. Only the final independently positive
    # segment survives. Otherwise suppression applies to the whole cue.
    if DENIAL.search(raw):
        chunks=CONTRAST.split(raw)
        if len(chunks)>1 and DENIAL.search(chunks[0]) and HIST.search(chunks[-1]) and not DENIAL.search(chunks[-1]):
            raw=chunks[-1].strip();prev=''
        else:return '', '', False,'explicit-suppress'
    if SHIFT.search(raw):
        raw=SHIFT.split(raw)[-1].strip();prev=''
        # Transition alone does not ask to recall. Require a new, explicit
        # historical cue after the marker, not spontaneous recalled overlap.
        if not HIST.search(raw):return '', '', False,'new-topic'
    if '而是' in raw and re.match(r'^(?:我(?:刚才)?说的)?不是',raw):
        raw=raw.rsplit('而是',1)[-1].strip();prev=''
    if routine_only(raw) or reject(raw):return '', '', False,'routine'
    # Full stage directions may carry explicit memory language. Only when
    # no recall marker exists, strip stage fragments to detect greetings/
    # gesture-only messages; meaningful remaining conversation is retained.
    if not HIST.search(raw):
        fragmentless=STAGE_FRAGMENT.sub(' ',raw).strip()
        if not fragmentless or routine_only(fragmentless) or ACTION_SCENE.fullmatch(PUNCT.sub('',fragmentless)):
            return '', '', False,'routine-stage'
        raw=fragmentless
    q=clean(raw);explicit=bool(HIST.search(q))
    if not q or reject(q) or NO_RECALL_ACK.fullmatch(PUNCT.sub('',q)):return '', '',False,'routine'
    if NEW_TASK.search(q) and not explicit:return '', '',False,'new-task'
    surface=PUNCT.sub('',q)
    if not prev and (not AMBIG_TOKEN.sub('',surface) or bool(re.fullmatch(r'(?:你|我)?(?:刚才|之前|上次)?(?:说|讲|提到)?(?:的)?(?:是)?(?:什么|哪个|哪件|啥|谁)(?:来着|呢|吗|呀)?',surface))):
        return '', '',False,'unresolved-reference'
    # Never feed context into a nonreferential topic just because similar
    # words occurred before. An explicit ellipsis can use the approved
    # prior, otherwise require actual lexical continuity.
    if prev and not ELLIPSIS.search(q) and not (exact_terms(q)&exact_terms(prev)):
        prev=''
    return q,prev,explicit,''
