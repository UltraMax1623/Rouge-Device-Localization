"""Run from the project root with the ML Python environment. Use --report with the document runtime."""
import csv
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data/simulation_5550/full_1_to_3m.csv"
OUT = ROOT / "outputs/rssi_model_study"
OUT.mkdir(exist_ok=True, parents=True)


def benchmark():
    import hashlib
    import joblib
    import numpy as np
    from sklearn.base import clone
    from sklearn.ensemble import ExtraTreesRegressor, RandomForestRegressor
    from sklearn.linear_model import Ridge
    from sklearn.model_selection import GroupKFold
    from sklearn.neighbors import KNeighborsRegressor
    from sklearn.neural_network import MLPRegressor
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import PolynomialFeatures, StandardScaler

    with DATA.open(newline="") as stream:
        rows = list(csv.DictReader(stream))
    # Interleave each receiver's RSSI and local coordinates. Distances use metres.
    anchors = np.array([[0,0],[1,0],[0,1],[1,1]])
    sides = np.array([float(r["side_length_m"]) for r in rows])
    assert set(sides) == {1,2,3}
    signals = np.array([[float(r[f"rssi_mean_{b:02}"]) for b in range(1,5)] for r in rows])
    inputs = np.concatenate([signals[:,:,None], sides[:,None,None]*anchors[None,:,:]], axis=2).reshape(-1,12)
    coords = np.array([[float(r["target_x_m"]),float(r["target_y_m"])] for r in rows])
    train = np.flatnonzero([r["dataset_split"]=="train" for r in rows])
    test = np.flatnonzero([r["dataset_split"]=="test" for r in rows])
    groups = np.array([r["target_id"] for r in rows])
    assert not set(groups[train]) & set(groups[test])
    # Every fold holds out entire target positions across sizes and environments.
    folds = [(train[a],train[b]) for a,b in GroupKFold(5).split(train,groups=groups[train])]
    models = {
        "Centre": None, "Distance grid": None, "Relative distance grid": None,
        "Weighted grid 3 dB": None, "Weighted grid 5 dB": None,
        "Ridge": make_pipeline(StandardScaler(), Ridge(1.0)),
        "Quadratic ridge": make_pipeline(StandardScaler(), PolynomialFeatures(2), Ridge(10.0)),
        "7 nearest neighbours": make_pipeline(StandardScaler(), KNeighborsRegressor(7,weights="distance")),
        "Forest 32 depth 6": RandomForestRegressor(n_estimators=32,max_depth=6,random_state=42),
        "Forest 64 depth 9": RandomForestRegressor(n_estimators=64,max_depth=9,random_state=42),
        "Extra trees 48 depth 8": ExtraTreesRegressor(n_estimators=48,max_depth=8,random_state=42),
    }
    for widths in [(12,), (16,8), (32,16)]:
        name = "MLP " + "x".join(map(str,widths))
        models[name]=make_pipeline(StandardScaler(), MLPRegressor(hidden_layer_sizes=widths,max_iter=1200,random_state=42))

    # Search a continuous-area approximation, including points outside the square.
    # The search does not contain a lookup table of the test target coordinates.
    axis = np.linspace(-.35,1.35,35)
    grid = np.array([(x,y) for y in axis for x in axis])
    def fit_predict(name, fit_ids, eval_ids):
        if name=="Centre":
            return np.repeat(sides[eval_ids,None]/2,2,axis=1), None
        if "grid" in name:
            # Estimate one reference RSSI per board from the training fold only.
            distances=np.linalg.norm(coords[fit_ids,None,:]-sides[fit_ids,None,None]*anchors,axis=2)
            bias=np.median(signals[fit_ids]+20*np.log10(np.maximum(.2,distances)),axis=0)
            pred=np.empty((len(eval_ids),2))
            for size in (1,2,3):
                positions=grid*size
                distances=np.linalg.norm(positions[:,None,:]-size*anchors,axis=2)
                expected=bias-20*np.log10(np.maximum(.2,distances))
                for idx in np.flatnonzero(sides[eval_ids]==size):
                    residual=signals[eval_ids[idx]]-expected
                    if name.startswith("Relative"):
                        residual-=residual.mean(axis=1,keepdims=True)
                    if name.startswith("Weighted"):
                        # A shared signal offset represents transmitter power. Shrink it
                        # toward zero, then average plausible positions by likelihood.
                        residual -= 0.75*residual.mean(axis=1,keepdims=True)
                        cost=np.sum(residual**2,axis=1)
                        width=float(name.split()[2])
                        weights=np.exp(-(cost-cost.min())/(2*width**2))
                        pred[idx]=weights @ positions / weights.sum()
                    else:
                        pred[idx]=positions[np.argmin(np.sum(residual**2,axis=1))]
            return pred,bias
        model=clone(models[name]).fit(inputs[fit_ids],coords[fit_ids])
        return model.predict(inputs[eval_ids]),model

    def stats(errors):
        return [float(np.median(errors)),float(np.percentile(errors,90)),float(np.mean(errors))]
    scores={}
    for name in models:
        errors=[]
        for fit_ids, eval_ids in folds:
            pred,_=fit_predict(name,fit_ids,eval_ids)
            errors.extend(np.linalg.norm(pred-coords[eval_ids],axis=1))
        scores[name]={"cv":stats(errors)}
        print(name,scores[name]["cv"],flush=True)
    # Lock ranking before opening test outcomes. Worst common errors matter for a map pin.
    ranking=sorted(scores,key=lambda name:(scores[name]["cv"][1],scores[name]["cv"][0]))
    for name in ranking:
        pred,model=fit_predict(name,train,test)
        errors=np.linalg.norm(pred-coords[test],axis=1)
        scores[name]["test"]=stats(errors)
        scores[name]["sizes"]=[stats(errors[sides[test]==s]) for s in (1,2,3)]
        if name==ranking[0]:
            joblib.dump(model,OUT/"winner.joblib")
            np.savez(OUT/"verification.npz",inputs=inputs[test],pred=pred)
    result=dict(ranking=ranking,scores=scores,sha256=hashlib.sha256(DATA.read_bytes()).hexdigest(),
                train=len(train),test=len(test),measured=sum(r["data_origin"]=="measured" for r in rows),
                test_counts_by_side=[int(np.sum(sides[test]==size)) for size in (1,2,3)],
                measured_test=sum(rows[i]["data_origin"]=="measured" for i in test),
                synthetic_test=sum(rows[i]["data_origin"]=="synthetic" for i in test))
    (OUT/"results.json").write_text(json.dumps(result,indent=2))
    print("Selected",ranking[0],flush=True)


if __name__=="__main__" and len(sys.argv)==1:
    benchmark()

def export():
    """Build the winning grid estimator and verify the C++ on every test row."""
    import subprocess
    import shutil
    import numpy as np
    import joblib
    result=json.loads((OUT/"results.json").read_text())
    winner=result["ranking"][0]
    assert winner.startswith("Weighted grid"), "This exporter implements the weighted-grid family."
    width=float(winner.split()[2])
    bias=joblib.load(OUT/"winner.joblib")
    # One corner's distances suffice. Reflecting the grid gives the other corners.
    axis=np.linspace(-.35,1.35,35)
    table=np.array([[20*np.log10(max(.20,size*np.hypot(x,y))) for y in axis for x in axis]
                    for size in (1,2,3)])
    values=lambda a: ", ".join(f"{v:.8f}f" for v in a)
    header="#pragma once\n#include <math.h>\nnamespace Locator {\n"
    header+="static const float bias[4]={"+values(bias)+"};\n"
    header+="static const float loss[3][1225]={\n"+",\n".join("{"+values(a)+"}" for a in table)+"};\n"
    header+=r"""
// Coordinates are in metres, relative to board 01. x points toward 02, y toward 03.
// Inputs follow board order 01,02,03,04. Reject unsupported sizes and missing RSSI.
inline bool predict(const float rssi[4], int side, float &x, float &y) {
    if (side < 1 || side > 3) return false;
    for(int b=0;b<4;++b) if(!isfinite(rssi[b]) || rssi[b]>=0 || rssi[b]<-127) return false;
    float best=INFINITY, total=0, sx=0, sy=0;
    for(int j=0;j<35;++j) for(int i=0;i<35;++i) {
        const int k[]={35*j+i,35*j+34-i,35*(34-j)+i,35*(34-j)+34-i};
        float residual[4], sum=0, cost=0;
        for(int b=0;b<4;++b) {residual[b]=rssi[b]-bias[b]+loss[side-1][k[b]]; sum+=residual[b];}
        for(float v:residual) {float d=v-0.1875f*sum;cost+=d*d;}
        // Rescale all previous weights when the minimum cost improves.
        if(cost<best) {
            float scale=expf((cost-best)/DENOM);
            sx*=scale;sy*=scale;total*=scale;best=cost;
        }
        float w=expf((best-cost)/DENOM);
        sx+=w*i;sy+=w*j;total+=w;
    }
    x=side*(-.35f+.05f*sx/total); y=side*(-.35f+.05f*sy/total);
    return true;
}
}
""".replace("DENOM",f"{2*width**2:.1f}f")
    sketch=OUT/"locator_check"
    sketch.mkdir(exist_ok=True)
    (sketch/"locator.h").write_text(header)
    vectors=np.load(OUT/"verification.npz")
    first=vectors["inputs"][0]
    expected=vectors["pred"][0]
    (sketch/"locator_check.ino").write_text('#include "locator.h"\nvoid setup(){\n Serial.begin(115200); delay(1500);\n const float r[]={'+values(first[::3])+'};\n float x,y; unsigned long start=micros();\n Locator::predict(r,'+str(int(first[4]))+',x,y);\n unsigned long elapsed=micros()-start;\n Serial.printf("Predicted %.6f %.6f m; expected '+f'{expected[0]:.6f} {expected[1]:.6f}'+r' m; %lu us\n",x,y,elapsed);'+'\n}\nvoid loop(){}\n')
    # Native test runner calls the identical header used by the ESP32 sketch.
    import tempfile
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        src=Path(tmp)/"check.cpp"
        src.write_text('#include <cstdio>\n#include "locator.h"\nint main(){int s;float r[4],x,y;while(scanf("%d %f %f %f %f",&s,r,r+1,r+2,r+3)==5){if(!Locator::predict(r,s,x,y))return 1;printf("%.8f %.8f\\n",x,y);}return 0;}')
        exe=Path(tmp)/"check.exe"
        subprocess.run([shutil.which("g++"),"-std=c++11","-O2","-I",str(sketch),str(src),"-o",str(exe)],check=True)
        lines=[" ".join(map(str,[int(row[4]),*row[::3]])) for row in vectors["inputs"]]
        output=subprocess.check_output([str(exe)],input="\n".join(lines),text=True)
        predictions=np.array([list(map(float,line.split())) for line in output.splitlines()])
        delta=float(np.max(np.abs(predictions-vectors["pred"])))
        assert delta<.0001
    (OUT/"export.json").write_text(json.dumps(dict(max_coordinate_difference=delta,
        test_vectors=len(lines),constant_bytes=table.size*4+len(bias)*4)))
    print("Export verified",delta)


if __name__=="__main__" and "--export" in sys.argv:
    export()

def report():
    """Run this section with a Python runtime containing python-docx and Pillow."""
    from io import BytesIO
    from PIL import Image, ImageDraw, ImageFont
    from docx import Document
    from docx.shared import Inches, Pt, RGBColor
    result=json.loads((OUT/"results.json").read_text())
    export_stats=json.loads((OUT/"export.json").read_text())
    if "test_counts_by_side" not in result:
        # Older benchmark results can be supplemented only from the exact input used.
        import hashlib
        if hashlib.sha256(DATA.read_bytes()).hexdigest() != result["sha256"]:
            raise ValueError("Run the benchmark again to generate report counts for this dataset.")
        with DATA.open(newline="") as stream:
            test_rows=[r for r in csv.DictReader(stream) if r["dataset_split"]=="test"]
        result["test_counts_by_side"]=[sum(float(r["side_length_m"])==size for r in test_rows) for size in (1,2,3)]
        result["measured_test"]=sum(r["data_origin"]=="measured" for r in test_rows)
    scores=result["scores"]
    order=result["ranking"]
    winner=order[0]
    doc=Document()
    section=doc.sections[0]
    section.top_margin=section.bottom_margin=Inches(.72)
    normal=doc.styles["Normal"]
    normal.font.name="Calibri"
    normal.font.size=Pt(11)
    section.header.paragraphs[0].text="RSSI LOCALIZATION     /     MODEL STUDY"
    section.footer.paragraphs[0].text="ESP32-S3     /     Four receivers     /     1 to 3 metre squares"
    def table(headers,rows):
        t=doc.add_table(rows=1,cols=len(headers))
        t.style="Light Shading Accent 1"
        for cell,value in zip(t.rows[0].cells,headers):cell.text=value
        for row in rows:
            for cell,value in zip(t.add_row().cells,row):cell.text=str(value)
    def chart(labels,series,caption):
        # A directly labelled horizontal chart stays readable in printed Word pages.
        im=Image.new("RGB",(1100,100+len(labels)*82),"white")
        draw=ImageDraw.Draw(im)
        font=ImageFont.truetype("C:/Windows/Fonts/calibri.ttf",29)
        limit=max(series)*1.12
        for i,(label,value) in enumerate(zip(labels,series)):
            y=32+i*82
            draw.text((8,y),label,font=font,fill="#223745")
            end=345+int(630*value/limit)
            draw.rectangle((345,y+2,end,y+29),fill="#19766d" if i==0 else "#52839b")
            draw.text((end+9,y-3),f"{value:.2f} m",font=font,fill="#223745")
        stream=BytesIO();im.save(stream,format="PNG");stream.seek(0)
        doc.add_picture(stream,width=Inches(6.4))
        doc.add_paragraph(caption,style="Caption")
    doc.add_paragraph("WiFi localization model comparison",style="Title")
    doc.add_paragraph("Fourteen candidates for the ESP32-S3",style="Subtitle")
    med,p90,avg=scores[winner]["test"]
    doc.add_paragraph(f"The {winner.lower()} ranked first for controlling large errors at unseen target positions. Across {result['test']:,} test windows its median position error was {med:.3f} m. Nine out of ten estimates fell within {p90:.3f} m of the target.")
    chart([winner,"Best test P90 forest","Best test P90 MLP","Square centre"],
          [p90,min(scores[n]["test"][1] for n in order if "orest" in n or "trees" in n),
           min(scores[n]["test"][1] for n in order if "MLP" in n),scores["Centre"]["test"][1]],
          "Figure 1. Distance containing 90% of test predictions. Shorter bars mean smaller errors.")
    doc.add_heading("What the score measures",2)
    doc.add_paragraph("Each example supplies four mean signal strengths in dBm and the relative positions of four receivers. The output is a target coordinate pair in metres. Error is the straight-line distance between that pair and the labelled position. Targets can lie outside the receiver square.")
    doc.add_paragraph(f"The CSV contains {result['train']:,} training windows and {result['test']:,} test windows. The dataset includes {result['measured']} measured windows, with {result['measured_test']} in the test split. Field accuracy and performance on non-square layouts remain open questions.")
    doc.add_page_break()
    doc.add_heading("Ranking by unseen position error",1)
    doc.add_paragraph("We grouped training rows by target ID and refit each configuration in five folds. Holding a position out across environments and square sizes keeps its repeated windows together. The ranking uses pooled validation P90, with median as the tie breaker. Test scores describe the final fits. All distances are in metres.")
    table(["Rank","Configuration","Val. median","Val. P90","Test median","Test P90"],
          [[i,n,*[f"{x:.3f}" for x in scores[n]["cv"][:2]+scores[n]["test"][:2]]] for i,n in enumerate(order,1)])
    for name in ("Weighted grid 3 dB", "Weighted grid 5 dB"):
        median, p90 = scores[name]["cv"][:2]
        doc.add_paragraph(f"{name} had a validation median error of {median:.3f} m and a P90 error of {p90:.3f} m.")
    doc.add_page_break()
    doc.add_heading("How the candidates work",1)
    for title,body in [
        ("Distance grids","Fit four receiver reference levels to training data. Search 35 by 35 positions from -0.35 to 1.35 square widths on each axis. Each board predicts a 20 dB drop per tenfold distance increase, with a 0.20 m near-distance floor. The plain grid picks the smallest squared RSSI mismatch. The relative grid removes the mean mismatch first."),
        ("Weighted grids","Remove 75% of the shared RSSI mismatch to allow for differences in transmitter power. Average candidate coordinates with Gaussian weights. A 5 dB width allows more plausible locations to contribute than a 3 dB width."),
        ("Linear and quadratic ridge","Predict both coordinates from standardized inputs. Ridge limits how large fitted coefficients become. The quadratic variant adds products and squared inputs to represent interactions. Regularization strengths were 1 and 10 respectively."),
        ("Forests and extra trees","Average the coordinate predictions from several decision trees. The two forests used 32 or 64 trees with maximum depths of 6 or 9. Extra trees used 48 trees of depth 8 with randomized thresholds."),
        ("Nearest neighbours and neural networks","The neighbour model averages the seven closest standardized training examples using inverse-distance weights. Three neural networks use rectified-linear hidden layers with 12, 16 then 8, or 32 then 16 units. Each has two output values. Scaling is learned only from each training fold."),
        ("Square centre","Always predict the midpoint of the four anchors. This baseline shows how much improvement comes from the radio observations.")]:
        doc.add_heading(title,2);doc.add_paragraph(body)
    doc.add_page_break()
    doc.add_heading("Where the winner works best",1)
    by_size=scores[winner]["sizes"]
    table(["Square","Test windows","Median","P90","Mean"],[[f"{i} m",result["test_counts_by_side"][i-1],*[f"{x:.3f} m" for x in row]] for i,row in enumerate(by_size,1)])
    chart(["1 m square","2 m square","3 m square"],[v[1] for v in by_size],
          "Figure 2. The selected model's test P90 by receiver spacing.")
    doc.add_heading("Embedded inference",2)
    doc.add_paragraph(f"The Arduino header stores four fitted offsets and a reflected distance lookup table totalling {export_stats['constant_bytes']:,} bytes of float constants. Each prediction scores 1,225 grid points and accumulates a weighted position without allocating a grid in RAM. Host C++ matched Python on all {export_stats['test_vectors']:,} test inputs to within {export_stats['max_coordinate_difference']:.6f} m per coordinate.")
    doc.add_paragraph("The standalone locator_check sketch accepts RSSI in board order 01 through 04 and an integer side of 1, 2 or 3 m. Board 01 is the origin, x points toward 02 and y toward 03. The serial self-test prints expected coordinates and elapsed microseconds. Total firmware flash, peak runtime RAM and board latency require a linked build and hardware run.")
    doc.add_heading("Limits of the comparison",2)
    doc.add_paragraph("The simulation and grid models share a logarithmic distance assumption. This favours their agreement even with held-out positions. The test split has also been examined in previous experiments. Independent measured positions would be needed to confirm the ranking in a room.")
    doc.save(OUT/"Localization model study.docx")


if __name__=="__main__" and "--report" in sys.argv:
    report()
